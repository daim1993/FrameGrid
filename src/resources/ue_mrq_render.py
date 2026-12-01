# FrameGrid: renders one chunk of a Level Sequence with Movie Render Queue, then closes the editor.
# Launched by FrameGrid as:
#   UnrealEditor-Cmd.exe Project.uproject -ExecutePythonScript=ue_mrq_render.py -unattended ...
# The job settings come from a JSON file whose path is in the FRAMEGRID_UE_JOB environment variable.
# Requires the "Python Editor Script Plugin" and "Movie Render Queue" plugins.
import json
import os
import traceback

import unreal

CFG = {}
RESULT = {"success": False, "error": None, "frames": None}
_KEEP = {}


def log(msg):
    unreal.log("[FrameGrid] " + str(msg))


def write_result():
    path = CFG.get("resultFile")
    if not path:
        return
    try:
        with open(path, "w") as handle:
            json.dump(RESULT, handle)
    except Exception as exc:  # noqa: BLE001
        unreal.log_error("[FrameGrid] could not write result: %s" % exc)


def finish_and_quit():
    write_result()
    try:
        unreal.SystemLibrary.quit_editor()
    except Exception:  # noqa: BLE001
        pass


def set_prop(obj, name, value):
    try:
        obj.set_editor_property(name, value)
    except Exception:  # noqa: BLE001
        setattr(obj, name, value)


def on_finished(executor, success):
    RESULT["success"] = bool(success)
    if not success and not RESULT["error"]:
        RESULT["error"] = "Movie Render Queue reported a failure. See the log for details."
    log("render finished, success=%s" % success)
    finish_and_quit()


def on_errored(executor, pipeline, is_fatal, error_text):
    RESULT["error"] = str(error_text)
    unreal.log_error("[FrameGrid] " + str(error_text))


def output_class(fmt):
    names = {
        "png": "MoviePipelineImageSequenceOutput_PNG",
        "jpg": "MoviePipelineImageSequenceOutput_JPG",
        "exr": "MoviePipelineImageSequenceOutput_EXR",
        "bmp": "MoviePipelineImageSequenceOutput_BMP",
    }
    return getattr(unreal, names.get(fmt, names["png"]))


def main():
    job_file = os.environ.get("FRAMEGRID_UE_JOB", "")
    with open(job_file, "r") as handle:
        CFG.update(json.load(handle))
    log("job: %s" % json.dumps(CFG))

    if not CFG.get("sequence"):
        raise RuntimeError("No Level Sequence was given.")
    if not CFG.get("map"):
        raise RuntimeError("No map was given.")

    subsystem = unreal.get_editor_subsystem(unreal.MoviePipelineQueueSubsystem)
    queue = subsystem.get_queue()
    queue.delete_all_jobs()

    job = queue.allocate_new_job(unreal.MoviePipelineExecutorJob)
    job.job_name = CFG.get("jobName") or "FrameGrid"
    job.map = unreal.SoftObjectPath(CFG["map"])
    job.sequence = unreal.SoftObjectPath(CFG["sequence"])

    preset_path = (CFG.get("preset") or "").strip()
    if preset_path:
        preset = unreal.load_asset(preset_path.split(".")[0])
        if preset is None:
            raise RuntimeError("Could not load the Movie Render Queue preset: " + preset_path)
        job.set_configuration(preset)

    config = job.get_configuration()

    out = config.find_or_add_setting_by_class(unreal.MoviePipelineOutputSetting)
    set_prop(out, "output_directory", unreal.DirectoryPath(CFG["outputDir"]))
    set_prop(out, "file_name_format", "{sequence_name}.{frame_number}")
    set_prop(out, "zero_pad_frame_numbers", 5)
    set_prop(out, "override_existing_output", True)
    if CFG.get("start") is not None and CFG.get("end") is not None:
        set_prop(out, "use_custom_playback_range", True)
        set_prop(out, "custom_start_frame", int(CFG["start"]))
        set_prop(out, "custom_end_frame", int(CFG["end"]) + 1)  # end is exclusive in Movie Render Queue
    if CFG.get("width") and CFG.get("height"):
        set_prop(out, "output_resolution", unreal.IntPoint(int(CFG["width"]), int(CFG["height"])))

    # Exactly one image-sequence output in the chosen format (video outputs cannot be split across PCs).
    try:
        for setting in list(config.find_settings_by_class(unreal.MoviePipelineOutputBase)):
            config.remove_setting(setting)
    except Exception as exc:  # noqa: BLE001
        log("could not clear outputs: %s" % exc)
    config.find_or_add_setting_by_class(output_class(CFG.get("format", "png")))

    # Make sure something actually renders.
    has_pass = False
    try:
        has_pass = len(config.find_settings_by_class(unreal.MoviePipelineRenderPass)) > 0
    except Exception:  # noqa: BLE001
        has_pass = False
    if not has_pass:
        config.find_or_add_setting_by_class(unreal.MoviePipelineDeferredPassBase)

    executor = unreal.MoviePipelinePIEExecutor()
    executor.on_executor_finished_delegate.add_callable_unique(on_finished)
    try:
        executor.on_executor_errored_delegate.add_callable_unique(on_errored)
    except Exception:  # noqa: BLE001
        pass
    _KEEP["executor"] = executor  # keep a reference alive until the render finishes
    log("starting Movie Render Queue")
    subsystem.render_queue_with_executor_instance(executor)


try:
    main()
except Exception as exc:  # noqa: BLE001
    RESULT["success"] = False
    RESULT["error"] = "%s" % exc
    unreal.log_error("[FrameGrid] " + traceback.format_exc())
    finish_and_quit()
