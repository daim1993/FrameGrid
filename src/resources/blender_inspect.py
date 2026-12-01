# FrameGrid: reads scenes, frame ranges and cameras from a .blend file.
# Run as: blender -b --factory-startup file.blend --python blender_inspect.py
import json

import bpy


def scene_info(sc):
    r = sc.render
    try:
        fmt = r.image_settings.file_format
    except Exception:
        fmt = None
    try:
        is_movie = bool(r.is_movie_format)
    except Exception:
        is_movie = fmt in ("FFMPEG", "AVI_JPEG", "AVI_RAW")
    fps_base = r.fps_base or 1.0
    cams = sorted(o.name for o in sc.objects if o.type == "CAMERA")
    return {
        "name": sc.name,
        "start": sc.frame_start,
        "end": sc.frame_end,
        "step": sc.frame_step,
        "fps": round(r.fps / fps_base, 3),
        "width": r.resolution_x,
        "height": r.resolution_y,
        "percent": r.resolution_percentage,
        "engine": r.engine,
        "format": fmt,
        "isMovie": is_movie,
        "camera": sc.camera.name if sc.camera else None,
        "cameras": cams,
        "samples": getattr(getattr(sc, "cycles", None), "samples", None) if r.engine == "CYCLES" else None,
    }


def dependencies():
    """Every external file the .blend uses, as absolute paths (for Farm Sync)."""
    sequences = set()

    def mark(blocks, test):
        for b in blocks:
            try:
                if test(b) and b.filepath:
                    sequences.add(bpy.path.abspath(b.filepath, library=b.library))
            except Exception:
                pass

    mark(bpy.data.images, lambda b: b.source == "SEQUENCE")
    mark(bpy.data.movieclips, lambda b: b.source == "SEQUENCE")
    mark(getattr(bpy.data, "volumes", []), lambda b: b.is_sequence)
    mark(bpy.data.cache_files, lambda b: b.is_sequence)
    deps = []
    seen = set()
    try:
        paths = bpy.utils.blend_paths(absolute=True, packed=False, local=False)
    except Exception:
        paths = []
    for p in paths:
        if not p or p.startswith("<"):
            continue
        key = p.lower()
        if key in seen:
            continue
        seen.add(key)
        deps.append({"path": p, "seq": p in sequences})
    return deps


out = {
    "version": bpy.app.version_string,
    "active": bpy.context.scene.name if bpy.context.scene else None,
    "scenes": [scene_info(sc) for sc in bpy.data.scenes],
    "deps": dependencies(),
}
print("FRAMEGRID_JSON:" + json.dumps(out), flush=True)
