// FrameGrid: looks at the output module templates of this After Effects and saves its own ones.
// After Effects does not let a script choose the output format ("Format" is read-only), so every
// FrameGrid template starts from an existing template that already has the right format.
// ES3 only. Placeholders between double underscores are filled in by ae-templates.js.
(function () {
  var OUT = "__OUT__";
  var WANT = __WANT__; // [name, format pattern, channels, color, depths]
  var all = [], ready = [], errors = [], busy = false, bits = 0, comp = null, rq = null;

  function q(v) {
    return '"' + String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n\t]/g, " ") + '"';
  }
  function n(v) {
    var x = Number(v);
    return v === undefined || v === null || v === "" || isNaN(x) ? "null" : String(x);
  }
  function yes(v) { return v === true || v === 1 || /^(true|1)$/i.test(String(v)); }
  function om() { return rq.outputModule(1); } // always a new reference: saving a template invalidates the old one
  function read() {
    var s = om().getSettings(GetSettingsFormat.STRING);
    var u = om().getSettings(GetSettingsFormat.NUMBER);
    return { f: String(s["Format"]), c: Number(u["Channels"]), o: Number(u["Color"]), d: Number(u["Depth"]), x: yes(u["Resize"]) || yes(u["Crop"]), v: u["Video Output"] === undefined || yes(u["Video Output"]) };
  }
  function set(key, values) {
    for (var i = 0; i < values.length; i++) {
      var o = {};
      o[key] = values[i];
      try { om().setSettings(o); return; } catch (e) {}
    }
  }
  function good(r, w) {
    if (!new RegExp(w[1], "i").test(r.f) || r.x || !r.v) return false;
    if (w[2] !== null && r.c !== w[2]) return false;
    if (w[3] !== null && r.o !== w[3]) return false;
    if (w[4]) {
      for (var i = 0; i < w[4].length; i++) if (r.d === w[4][i]) return true;
      return false;
    }
    return true;
  }
  function has(name) {
    var t = om().templates;
    for (var i = 0; i < t.length; i++) if (String(t[i]) === name) return true;
    return false;
  }
  function line(name, r) {
    return "{" + '"name":' + q(name) + ',"format":' + q(r.f) + ',"channels":' + n(r.c) + ',"color":' + n(r.o) + ',"depth":' + n(r.d) + ',"changed":' + (r.x ? "true" : "false") + "}";
  }
  function adjust(w) {
    var channels = ["RGB", "RGB + Alpha", "Alpha"], colors = ["Straight (Unmatted)", "Premultiplied (Matted)"];
    var depths = { 24: "Millions of Colors", 32: "Millions of Colors+", 48: "Trillions of Colors", 64: "Trillions of Colors+", 96: "Floating Point", 128: "Floating Point+" };
    set("Video Output", ["true", true, 1]);
    set("Resize", ["false", false, 0]);
    set("Crop", ["false", false, 0]);
    if (w[2] !== null) set("Channels", [channels[w[2]], w[2]]);
    if (w[4]) set("Depth", [depths[w[4][0]], w[4][0]]);
    if (w[3] !== null) set("Color", [colors[w[3]], w[3]]);
    set("Use Comp Frame Number", ["true", true, 1]);
    try { om().postRenderAction = PostRenderAction.NONE; } catch (e) {}
  }
  function make(w) {
    // Already there and still right?
    if (has(w[0])) {
      om().applyTemplate(w[0]);
      if (good(read(), w)) return true;
    }
    for (var i = 0; i < all.length; i++) {
      if (!new RegExp(w[1], "i").test(all[i].f)) continue;
      try {
        om().applyTemplate(all[i].name);
        adjust(w);
        if (!good(read(), w)) continue;
        om().saveAsTemplate(w[0]);
        if (!has(w[0])) continue;
        om().applyTemplate(w[0]);
        if (good(read(), w)) return true;
      } catch (e) {
        errors.push(w[0] + " from " + all[i].name + ": " + e.toString());
      }
    }
    return false;
  }

  try { app.beginSuppressDialogs(); } catch (e0) {}
  try {
    // Somebody is working in this After Effects: leave their project alone.
    if (app.project && (app.project.file || app.project.numItems > 0 || app.project.dirty)) busy = true;
  } catch (e1) {}

  if (!busy) {
    try {
      if (!app.project) app.newProject();
      try { app.project.bitsPerChannel = 32; } catch (e2) {}
      comp = app.project.items.addComp("FrameGrid templates", 64, 64, 1, 1, 24);
      rq = app.project.renderQueue.items.add(comp);
      var names = om().templates, i, r;
      for (i = 0; i < names.length; i++) {
        if (/^_HIDDEN/i.test(String(names[i]))) continue;
        try {
          om().applyTemplate(String(names[i]));
          r = read();
          r.name = String(names[i]);
          all.push(r);
        } catch (e3) {}
      }
      // plain templates first: the fewer settings have to change, the better
      all.sort(function (a, b) { return (a.x ? 1 : 0) - (b.x ? 1 : 0); });
      for (i = 0; i < WANT.length; i++) {
        try {
          if (make(WANT[i])) {
            ready.push(line(WANT[i][0], read()));
            bits += Math.pow(2, i);
          }
        } catch (e4) {
          errors.push(WANT[i][0] + ": " + e4.toString());
        }
      }
    } catch (e5) {
      errors.push(e5.toString());
    }
    try { rq.remove(); } catch (e6) {}
    try { comp.remove(); } catch (e7) {}
    try { app.preferences.saveToDisk(); } catch (e8) {}
  }

  // Writing files can be switched off in the After Effects preferences. The exit code still gets through.
  try {
    var list = [], errs = [], k;
    for (k = 0; k < all.length; k++) list.push(line(all[k].name, all[k]));
    for (k = 0; k < errors.length && k < 20; k++) errs.push(q(errors[k]));
    var f = new File(OUT);
    f.encoding = "UTF-8";
    if (f.open("w")) {
      f.write('{"busy":' + (busy ? "true" : "false") + ',"version":' + q(app.version) + ',"ready":[' + ready.join(",") + '],"all":[' + list.join(",") + '],"errors":[' + errs.join(",") + "]}");
      f.close();
    }
  } catch (e9) {}

  try { app.endSuppressDialogs(false); } catch (e10) {}
  if (busy) return;
  try { app.exitCode = 128 + bits; } catch (e11) {}
  try { app.project.close(CloseOptions.DO_NOT_SAVE_CHANGES); } catch (e12) {}
  try { app.exitAfterLaunchAndEval = true; } catch (e13) {}
  try { app.quit(); } catch (e14) {}
})();
