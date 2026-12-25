# FrameGrid 2

One render farm app for **After Effects, Blender, 3ds Max and Unreal Engine**.
It replaces the two old Python farms (`renderfarm aftereffects` and `renderfarm - blender`).

![Render queue](docs/queue.png)

## Set up the farm (once)

1. Run `FrameGrid-Setup-2.5.0.exe` on every PC. It installs with one click, allows FrameGrid through Windows Firewall, and adds **Render with FrameGrid** to the right-click menu of `.aep`, `.blend`, `.max` and `.uproject` files.
2. Open FrameGrid on the PC that should run the farm. It looks for a farm on the network, finds none and becomes the manager.
3. Open FrameGrid on the other PCs. They find the manager by themselves and show up under **Nodes**.

## Updates

FrameGrid updates itself from the releases of this GitHub repository. Every PC looks for a new version when it starts and every 4 hours, downloads it, checks it and installs it when nobody needs the PC: a render PC first finishes its chunk, the PC that runs the farm waits until the queue is empty, and an open window waits until you leave the PC for 10 minutes. The button in the title bar installs it right away. Settings, the queue and rendered files stay. If an update cannot be installed, the old version keeps running.

- **Publish a new version:** double-click `Publish-Update.cmd`, type what is new and press Y. GitHub tests the code, builds the installer and publishes it (about 10 minutes). Follow it on the Actions page of the repository.
- **Private repository:** every PC needs a read-only access token once: Settings → Updates. The field appears when it is needed. A public repository needs nothing.
- **Version 2.3 and older** cannot update themselves. Install the newest version on those PCs by hand once.
- The installer puts FrameGrid in `%LOCALAPPDATA%\Programs\FrameGrid`. Windows asks for permission only at that first install, for the firewall.

Nothing else is needed: no Python, no command lines. Each PC finds its own installed After Effects, Blender, 3ds Max and Unreal versions, and only gets chunks for software it has.

## Render something

Drop a project file anywhere in the window, or right-click it in Explorer → **Render with FrameGrid**.

- **Blender**: scenes, frame range, cameras and resolution are read from the .blend file.
- **After Effects**: compositions are read from the .aep file with their size, frame rate, work area and length, so the frame range fills in by itself (one click switches between work area and whole comp). After Effects doesn't even need to be installed on the submitting PC.
- **Unreal Engine**: maps, level sequences and Movie Render Queue presets are found in the project.
- **3ds Max**: enter a frame range and, optionally, a camera.

Then press **Render**. The frames are split into chunks and sent to every PC that has the software. The job shows a live grid of frames, colored by the PC that rendered each one. Finished frames fly in from the PC that made them, and every PC keeps its color. For very long renders one tile stands for several frames (hover to see which).

### No shared folders needed: Farm Sync

Render straight from your Desktop, a USB drive or any local folder. When you press Render, FrameGrid:

1. **Finds every file the project uses**: footage in the .aep, textures, caches and linked .blend files in Blender, maps and xrefs in 3ds Max, the whole Unreal project except its caches. Missing files are listed before you start.
2. **Sends them to the render PCs over the network**, split across several PCs at once. A PC that already has the files passes them on to the others.
3. **Keeps a copy on each PC** with the original folder layout, and points the project at it. After Effects footage paths, Blender file paths and 3ds Max map paths are relinked automatically. Files that did not change are never sent again.
4. **Sends the finished frames back** into the output folder on your PC, so you see them arrive like a local render. Keep FrameGrid running on your PC until the render is done.

#### When the project names files that are not there

A project copied from another PC, moved to a new folder or made on a drive that is not plugged in still names the old paths (`E:\Footage\clip.mp4`). Before calling a file missing, FrameGrid looks for it:

1. next to the project and in the folders above it, keeping as much of the old folder layout as fits (`E:\Job\Footage\clip.mp4` is found at `<project folder>\Footage\clip.mp4`)
2. at the same path on the other drives of the PC
3. in folders you pointed at before, by file name
4. on every other FrameGrid PC of the farm: the PC the project was made on usually still has the file at exactly that path

Files found this way are listed under **Project files** with the place they were found, and are sent from there. The render PCs still get them at the path the project names, so nothing in the project has to be changed. Image sequences are found as a whole. One found file also tells FrameGrid where the rest of its folder went.

Anything still missing gets a **Find them…** button: pick the folder, and FrameGrid searches it and its subfolders and remembers it (Settings → Sending project files → Look here for files that moved).

A file that lives on another farm PC is downloaded from that PC, so FrameGrid has to be running there during the render. Other PCs only hand out pictures, video, sound, 3D and project files on request, never documents, and only to PCs on the same network. Switch it off per PC in Settings if you prefer.

The copies live in `%LOCALAPPDATA%\FrameGrid\cache` (change it in Settings → Sending project files) and are removed after two weeks without use.

Already working from a NAS or shared folder? Choose **They are in a shared folder** and the PCs open the files directly. FrameGrid turns `D:\Projects\shot.blend` into `\\THIS-PC\Projects\shot.blend` when `D:\Projects` is shared, and mapped drives (`Z:`) into their network path.

## Engine notes

| Software | What FrameGrid runs | Notes |
|---|---|---|
| After Effects | `aerender.exe` | No templates to prepare. The first time, FrameGrid opens After Effects in the background, looks at its output templates and saves its own from them. A script can't create a template for a format After Effects has no template for, so in that case the PC renders TIFF (or Photoshop / QuickTime) and FrameGrid converts it to PNG, JPEG, EXR or MP4. If a template goes missing later, the chunk switches to another one by itself. MP4/MOV render on one PC. |
| Blender | `blender.exe -b` | Format and frame range are forced on the command line, so the "rendered .exr but expected .png" problem of the old farm cannot happen. "Render without my add-ons" helps when broken add-ons crash the render. |
| 3ds Max | `3dsmaxcmd.exe` | Uses the scene's renderer and settings. Empty frame range = the range saved in the scene, on one PC. |
| Unreal Engine | `UnrealEditor-Cmd.exe` + Movie Render Queue | Enable **Python Editor Script Plugin** and **Movie Render Queue** in the project. The right engine version is picked from the .uproject file. |

## What happens when things go wrong

- **A PC crashes or is switched off**: its chunk goes back into the queue after 20 seconds and another PC renders it.
- **A render stops halfway through a chunk**: the frames that were rendered are kept, and only the missing frames are queued again.
- **A chunk fails**: it is retried (2 times by default), on a different PC when one is available. The error and the log are shown in the job (chevron button → Log).
- **A program crashes while saving a frame**: the half-written image is dropped and rendered again (PNG, JPEG, TIFF and EXR).
- **A render hangs**: if the program prints nothing and saves no frame for 3 hours, it is stopped and the chunk is tried again. Change or switch this off in Settings → Render software. Raise it if one frame can take longer than that.
- **Power cut or full disk**: the queue and the settings are restored from their last good copy.
- **Two PCs have the same name** (cloned Windows): the second one is told to pick another name instead of taking the first one's chunks.
- **Not enough disk space** for the project files: the PC says so before it starts downloading.
- **Cancel** stops the renders that are running, on every PC.

## MP4 when done

Turn on **Make an MP4 from the frames** under More options. The manager joins the finished sequence into an H.264 MP4 with the bundled ffmpeg. A finished job also has a film button to do it afterwards.

## Animations and render speed

Animations draw only while something changes, run at a lower rate while the PC is rendering or the window is in the background, and stop when it is hidden. Turn them off in Settings → This PC → Reduce animations.

## Troubleshooting

- **A PC does not appear under Nodes**: both PCs must be on the same network and farm name. If discovery is blocked (VPN, separate subnets), enter the manager address in Settings → Farm on that PC. The address is shown under Nodes on the manager.
- **"This PC cannot find the project"**: that PC cannot open the path. Use a shared folder, or add a path mapping in Settings → Different drive letters.
- **After Effects: template not found**: only happens with *My own output template*. Save it under the same name on every PC (Edit → Templates → Output Module), or pick another format.
- **After Effects: check what works on a PC**: close After Effects there, then Settings → Render software → *Set up output templates now*.
- **EXR without values above white**: that PC has no OpenEXR or 32-bit template. In After Effects, save an output module template with the format OpenEXR Sequence, then run the setup again.
- Logs: Settings → Activity → *Open the log folder*. Each chunk has its own log file in `logs\tasks`.

## Ports

TCP 47800 (manager API), TCP 47802 (sending project files and frames) and UDP 47801 (discovery); each moves to the next free port if busy. The installer allows FrameGrid in Windows Firewall; a portable copy asks once.

## Build from source

Needs Node.js 20 or newer.

- `Run-From-Source.cmd` installs the dependencies and starts the app.
- `Build-Installer.cmd` builds the installer on this PC (needs Node.js and NSIS). Normally GitHub does this, see Updates.
- `npm test` runs the farm tests (manager, nodes, crash recovery, cancel, partial chunks, hanging renders, damaged files) with a simulated render engine.

```
src/
  core/        manager (queue + HTTP API), render node, discovery, frame publishing, MP4 encoder
  sync/        Farm Sync: dependency finder, file server on every PC, node cache and frame upload
  engines/     aftereffects.js, blender.js, max.js, unreal.js (+ .aep composition reader)
  resources/   blender_inspect.py, ue_mrq_render.py
  main/        Electron main process, tray, IPC
  renderer/    the interface (no framework, Archivo font): motion.js (animation clock, flying frames), grid.js (frame grid), hero.js (empty queue), app.js
build/         installer icon, firewall + Explorer menu script
test/          tests and a fake render engine
```

## What changed from the old farms

| Old (Python) | FrameGrid 2 |
|---|---|
| Two copies of the same code, one per app | One app, four engines |
| Blender jobs failed: `-F` never passed, `[#####]` written literally | Format and frame pattern set per engine |
| Partly rendered chunks thrown away ("Only 14 of 25 frames") | Rendered frames kept, missing ones re-queued |
| Chunk of a crashed PC stuck on "running" forever | Re-queued after 20 s |
| Failed chunks retried only by hand | Automatic retries on another PC |
| Cancel left running renders going | Cancel stops running renders |
| Any PC took any job | Chunks only go to PCs with the software |
| Chunks rendered into the network log folder, then copied again | Rendered on the local disk, copied once |
| Logs only on the worker PC | Live log of every chunk in the app |
| Python required on every PC | One installer, nothing else |
| Projects had to be in the same shared path on every PC | Farm Sync sends the project, footage and textures to the render PCs and the frames back |
| After Effects: frame range typed by hand | Read from the composition (work area or whole comp) |
