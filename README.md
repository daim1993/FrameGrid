# FrameGrid 2

One render farm app for **After Effects, Blender, 3ds Max and Unreal Engine**.
It replaces the two old Python farms (`renderfarm aftereffects` and `renderfarm - blender`).

![Render queue](docs/queue.png)

## Set up the farm (once)

1. Run `FrameGrid-Setup-2.2.0.exe` on every PC. It installs with one click, allows FrameGrid through Windows Firewall, and adds **Render with FrameGrid** to the right-click menu of `.aep`, `.blend`, `.max` and `.uproject` files.
2. Open FrameGrid on the PC that should run the farm. It looks for a farm on the network, finds none and becomes the manager.
3. Open FrameGrid on the other PCs. They find the manager by themselves and show up under **Nodes**.

For the portable build, copy `FrameGrid-Portable-2.2.1.zip` to the PC, extract it to a permanent place and double-click `FrameGrid.exe`. On the first start it adds its own desktop and Start menu shortcuts and the right-click menu entry. Allow it when Windows Firewall asks (private networks). To update a PC, finish any active rendering, quit FrameGrid from the tray, and replace the files in the existing FrameGrid folder.

Nothing else is needed: no Python, no command lines. Each PC finds its own installed After Effects, Blender, 3ds Max and Unreal versions, and only gets chunks for software it has.

## Render something

Drop a project file anywhere in the window, or right-click it in Explorer → **Render with FrameGrid**.

- **Blender**: scenes, frame range, cameras and resolution are read from the .blend file.
- **After Effects**: compositions are read from the .aep file with their size, frame rate, work area and length, so the frame range fills in by itself (one click switches between work area and whole comp). After Effects doesn't even need to be installed on the submitting PC.
- **Unreal Engine**: maps, level sequences and Movie Render Queue presets are found in the project.
- **3ds Max**: enter a frame range and, optionally, a camera.

Then press **Render**. The frames are split into chunks and sent to every PC that has the software. The job shows a live grid of frames, colored by the PC that rendered each one.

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
| After Effects | `aerender.exe` | PNG, JPEG and EXR need output module templates; FrameGrid creates them on each PC the first time (After Effects opens in the background once). TIFF and Photoshop sequences use built-in templates. MP4/MOV render on one PC. |
| Blender | `blender.exe -b` | Format and frame range are forced on the command line, so the "rendered .exr but expected .png" problem of the old farm cannot happen. "Render without my add-ons" helps when broken add-ons crash the render. |
| 3ds Max | `3dsmaxcmd.exe` | Uses the scene's renderer and settings. Empty frame range = the range saved in the scene, on one PC. |
| Unreal Engine | `UnrealEditor-Cmd.exe` + Movie Render Queue | Enable **Python Editor Script Plugin** and **Movie Render Queue** in the project. The right engine version is picked from the .uproject file. |

## What happens when things go wrong

- **A PC crashes or is switched off**: its chunk goes back into the queue after 20 seconds and another PC renders it.
- **A render stops halfway through a chunk**: the frames that were rendered are kept, and only the missing frames are queued again.
- **A chunk fails**: it is retried (2 times by default), on a different PC when one is available. The error and the log are shown in the job (chevron button → Log).
- **Cancel** stops the renders that are running, on every PC.

## MP4 when done

Turn on **Make an MP4 from the frames** under More options. The manager joins the finished sequence into an H.264 MP4 with the bundled ffmpeg. A finished job also has a film button to do it afterwards.

## Troubleshooting

- **A PC does not appear under Nodes**: both PCs must be on the same network and farm name. If discovery is blocked (VPN, separate subnets), enter the manager address in Settings → Farm on that PC. The address is shown under Nodes on the manager.
- **"This PC cannot find the project"**: that PC cannot open the path. Use a shared folder, or add a path mapping in Settings → Different drive letters.
- **After Effects: template not found**: Settings → Render software → *Set up PNG/JPEG/EXR templates now*, or pick TIFF / Photoshop sequence.
- Logs: Settings → Activity → *Open the log folder*. Each chunk has its own log file in `logs\tasks`.

## Ports

TCP 47800 (manager API), TCP 47802 (sending project files and frames) and UDP 47801 (discovery); each moves to the next free port if busy. The installer allows FrameGrid in Windows Firewall; the portable version asks once.

## Build from source

Needs Node.js 20 or newer.

- `Run-From-Source.cmd` installs the dependencies and starts the app.
- `Build-Installer.cmd` builds `dist\FrameGrid-Setup-2.2.0.exe`.
- `npm test` runs the farm tests (manager, two nodes, crash recovery, cancel, partial chunks) with a simulated render engine.

```
src/
  core/        manager (queue + HTTP API), render node, discovery, frame publishing, MP4 encoder
  sync/        Farm Sync: dependency finder, file server on every PC, node cache and frame upload
  engines/     aftereffects.js, blender.js, max.js, unreal.js (+ .aep composition reader)
  resources/   blender_inspect.py, ue_mrq_render.py
  main/        Electron main process, tray, IPC
  renderer/    the interface (no framework, Archivo font)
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
