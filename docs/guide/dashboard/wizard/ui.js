/* The install wizard page: reads the form, shows errors or the command. The logic is in wizard.js. */
(function () {
  "use strict";
  var W = window.ALWizard;
  var $ = function (id) { return document.getElementById(id); };
  var root = document.documentElement;

  // Theme, as in the dashboard
  var applyTheme = function (choice) {
    if (choice === "auto") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", choice);
    document.querySelectorAll("[data-theme-choice]").forEach(function (b) {
      b.setAttribute("aria-pressed", String(b.getAttribute("data-theme-choice") === choice));
    });
  };
  var savedTheme = "dark";
  try { savedTheme = localStorage.getItem("wizard-theme") || "dark"; } catch (e) { /* storage off: keep dark */ }
  applyTheme(savedTheme);
  document.querySelectorAll("[data-theme-choice]").forEach(function (b) {
    b.addEventListener("click", function () {
      var c = b.getAttribute("data-theme-choice");
      applyTheme(c);
      try { localStorage.setItem("wizard-theme", c); } catch (e) { /* storage off */ }
    });
  });

  // The header menu, as in the dashboard. Escape, a press outside or Tab out of it closes it
  var menuOpen = function (open, focusButton) {
    $("menu").hidden = !open;
    $("menu-btn").setAttribute("aria-expanded", String(open));
    if (open) { var first = document.querySelectorAll("[data-theme-choice]")[0]; if (first) first.focus(); }
    else if (focusButton) $("menu-btn").focus();
  };
  $("menu-btn").addEventListener("click", function () { menuOpen($("menu").hidden); });
  ["pointerdown", "click"].forEach(function (t) {
    document.addEventListener(t, function (e) {
      if (!$("menu").hidden && !e.target.closest(".menu-wrap")) menuOpen(false);
    });
  });
  document.addEventListener("focusout", function (e) {
    if (!$("menu").hidden && e.relatedTarget && !e.relatedTarget.closest(".menu-wrap")) menuOpen(false);
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && !$("menu").hidden) menuOpen(false, true);
  });

  var zone = "UTC";
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch (e) { /* keep UTC */ }
  var answers = W.defaults(zone);

  if (!W.RELEASE.stamped) $("unstamped").hidden = false;
  $("nodesetup").hidden = !W.RELEASE.setup;
  $("relver").textContent = W.RELEASE.stamped ? "Installer release " + W.RELEASE.version + "." : "";

  // Fill the inputs from the answers
  document.querySelectorAll("[data-f]").forEach(function (el) {
    var k = el.getAttribute("data-f");
    if (el.type === "checkbox") el.checked = !!answers[k];
    else el.value = answers[k];
  });

  // Each field names its error line, so a screen reader reads the two together
  document.querySelectorAll("[data-f], [data-seg]").forEach(function (el) {
    var id = "e-" + (el.getAttribute("data-f") || el.getAttribute("data-seg"));
    if ($(id)) el.setAttribute("aria-describedby", id);
  });
  $("hint-name").textContent = W.RELEASE.names
    ? "Shown at the top of the dashboard and in the browser's tab. Anyone who can open the page sees it, before signing in too."
    : "The installer prints it. Installer release " + W.RELEASE.version + " does not show it in the dashboard.";

  var secret = null; // shown once, then dropped
  var hash = null;
  var newClaim = function () {
    secret = W.claimSecret(function (n) { return crypto.getRandomValues(new Uint8Array(n)); });
    hash = W.claimHash(secret);
    $("secret").textContent = secret;
    $("claimshow").hidden = false;
    $("claimhidden").hidden = true;
  };

  // How many nodes must agree, as the lists and the percentage are typed
  var syncVotes = function () {
    var other = W.nodeLines(answers.otherNodes);
    var percent = /^[0-9]{1,3}$/.test(answers.consensus) ? Number(answers.consensus) : 0;
    var n = other.nodes ? other.nodes.length + 1 : 0;
    $("hint-votes").textContent = n && percent > 50 && percent <= 100
      ? (n === 1 ? "With no other nodes this node commits transactions alone." : W.votesNeeded(n, percent) + " of " + n + " nodes must agree.")
      : "";
  };

  var syncSegs = function () {
    document.querySelectorAll("[data-seg]").forEach(function (g) {
      var k = g.getAttribute("data-seg");
      g.querySelectorAll("button").forEach(function (b) {
        b.setAttribute("aria-pressed", String(b.getAttribute("data-v") === answers[k]));
      });
    });
    var os = answers.os;
    $("note-macos").hidden = os !== "macos";
    $("note-windows").hidden = os !== "windows";
    $("rest").hidden = os === "macos";
    $("result").hidden = os === "macos";
    $("updates").hidden = answers.components === "agent";
    $("names").hidden = answers.reach === "local";
    $("files").hidden = answers.tlsMode !== "files";
    $("tzbox").hidden = answers.windowPreset === "none";
    var fresh = !!W.RELEASE.setup && answers.nodeSetup === "new";
    $("newnode").hidden = !fresh;
    $("chainbox").hidden = answers.purpose !== "production";
    $("hint-folder").textContent = fresh
      ? "The folder must exist and belong to the node user. The engine must be installed (npm install -g @activeledger/activeledger); the node need not have run."
      : "The folder holding the node's config.json and .identity. The node must be installed and run once first.";
    $("hint-tls").textContent = answers.tlsMode === "files"
      ? "Your own certificate and key, for example from your company CA. The agent reads them."
      : "The agent makes its own CA and certificate. You trust the CA once on each device.";
  };

  // What follows from the answers as they are typed
  var syncAnswers = function () {
    syncVotes();
    var follows = W.listenAddress(Object.assign({}, answers, { listenHost: "" }));
    $("f-listenHost").placeholder = follows || "192.168.1.10";
    $("hint-listen").textContent = (follows ? "Empty: " + follows + ". " : "") + (answers.reach === "local" ? "" : "A private address of this host, or ") + "127.0.0.1 or ::1. Ports below 1024 use a systemd socket.";
    $("hint-reach").textContent = answers.reach === "local"
      ? "The dashboard answers on this host only, without HTTPS. From another machine, open an SSH tunnel first."
      : "The dashboard answers on this host's private address, over HTTPS. " + W.openPort(answers.port);
    $("hint-address").textContent = W.listenNote(answers);
    if (W.listenNeeded(answers)) $("more-reach").open = true;
    var warning = W.loopbackWarning(answers);
    $("note-loopback").hidden = !warning;
    if ($("note-loopback").textContent !== warning) $("note-loopback").textContent = warning;

    var list = $("live");
    list.textContent = "";
    W.overview(answers).forEach(function (r) {
      ["dt", "dd"].forEach(function (tag, i) {
        var el = document.createElement(tag);
        el.textContent = r[i];
        list.appendChild(el);
      });
    });
    var todo = check(), names = Object.keys(todo);
    $("todo-h").textContent = names.length ? "Still to do" : "Every answer is in. Make the command.";
    $("todo").textContent = "";
    names.forEach(function (k) {
      var li = document.createElement("li");
      li.textContent = todo[k];
      $("todo").appendChild(li);
    });
    showErrors(todo);
    if (asked) $("formerr").textContent = names.length === 1 ? "One answer needs fixing." : names.length ? names.length + " answers need fixing." : "";
  };

  /** The errors of the answers as they are; the claim code is made with the command */
  var check = function () {
    return W.buildConfig(answers, { now: Date.now(), claimHash: hash || W.claimHash("") }).errors || {};
  };

  /** The command on the page is of earlier answers: it stays to look at, greyed, and cannot be copied */
  var setStale = function (stale) {
    $("cmdcard").classList.toggle("old", stale);
    $("cmd").inert = stale;
    $("copy").disabled = stale;
    $("stale").hidden = !stale;
    $("sumcard").hidden = stale;
    $("livecard").hidden = !stale;
    if (stale) $("copied").textContent = $("said").textContent = "";
  };
  var changed = function () {
    if (!$("cmdcard").hidden) setStale(true);
    syncAnswers();
  };

  document.querySelectorAll("[data-seg]").forEach(function (g) {
    var k = g.getAttribute("data-seg");
    g.addEventListener("click", function (e) {
      var b = e.target.closest("button[data-v]");
      if (!b) return;
      var v = b.getAttribute("data-v");
      if (k === "os" && v !== answers.os) {
        // Swap the default folder for the other system's, never a typed one
        var unixDir = W.defaults().nodeDir, winDir = "C:\\activeledger\\node";
        if (v === "windows" && answers.nodeDir === unixDir) answers.nodeDir = winDir;
        if (v !== "windows" && answers.nodeDir === winDir) answers.nodeDir = unixDir;
        $("f-nodeDir").value = answers.nodeDir;
      }
      // The other place needs another address
      if (k === "reach" && v !== answers.reach) $("f-listenHost").value = answers.listenHost = "";
      answers[k] = v;
      syncSegs();
      changed();
    });
  });
  document.querySelectorAll("[data-f]").forEach(function (el) {
    var k = el.getAttribute("data-f");
    el.addEventListener(el.type === "checkbox" ? "change" : "input", function () {
      answers[k] = el.type === "checkbox" ? el.checked : el.value;
      changed();
    });
    el.addEventListener("focusout", function () {
      left[k] = true;
      if (!pressing) showErrors(check());
    });
  });
  // An error line shown between the press and the release of a button would move the button away from the pointer
  document.addEventListener("pointerdown", function () { pressing = true; }, true);
  ["pointerup", "pointercancel"].forEach(function (t) {
    document.addEventListener(t, function () {
      pressing = false;
      setTimeout(function () { showErrors(check()); }, 0);
    }, true);
  });

  // Fields the user has left, whose errors are shown; every field once the command was asked for
  var left = {}, asked = false, pressing = false;
  var showErrors = function (errors) {
    document.querySelectorAll(".err[id^='e-']").forEach(function (p) { p.textContent = ""; });
    document.querySelectorAll("[aria-invalid]").forEach(function (i) { i.removeAttribute("aria-invalid"); });
    var first = null;
    Object.keys(errors).forEach(function (k) {
      if (!asked && !left[k]) return;
      var p = $("e-" + k);
      if (p) p.textContent = errors[k];
      var input = $("f-" + k);
      if (input) {
        input.setAttribute("aria-invalid", "true");
        if (input.closest("details")) input.closest("details").open = true;
        if (!first || (first.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_PRECEDING)) first = input;
      }
    });
    return first;
  };

  var render = function () {
    var out = W.plan(answers, { now: Date.now(), claimHash: hash });
    asked = true;
    if (out.errors) {
      changed();
      var first = showErrors(out.errors);
      if (first) first.focus();
      return;
    }
    asked = false;
    left = {};
    showErrors({});
    $("formerr").textContent = "";
    $("cmd").textContent = out.command;
    $("cfgsha").textContent = out.sha256;
    $("expires").textContent = new Date(out.expires).toLocaleString() + " (" + out.expires + ")";
    $("cmdhint").textContent = answers.os === "windows"
      ? "In PowerShell run as Administrator. One line."
      : "In a shell on the host (it uses sudo when you are not root). One line.";
    $("copied").textContent = "";
    var sum = $("summary");
    sum.textContent = "";
    out.summary.forEach(function (s) {
      var h = document.createElement("h3");
      h.textContent = s.title;
      var ul = document.createElement("ul");
      s.items.forEach(function (t) {
        var li = document.createElement("li");
        li.textContent = t;
        ul.appendChild(li);
      });
      sum.appendChild(h);
      sum.appendChild(ul);
    });
    $("cmdcard").hidden = false;
    setStale(false);
    $("claimcard").hidden = false;
    $("said").textContent = "The command is ready.";
    if (window.matchMedia("(max-width: 1099px)").matches) $("claimcard").scrollIntoView({ block: "start" });
  };

  $("form").addEventListener("submit", function (e) {
    e.preventDefault();
    if (answers.os === "macos") return;
    if (!hash) newClaim();
    render();
  });

  $("wrote").addEventListener("click", function () {
    secret = null;
    $("secret").textContent = "";
    $("claimshow").hidden = true;
    $("claimhidden").hidden = false;
    // The button is gone: on to the command, or to a new code when that command is of earlier answers
    ($("copy").disabled ? $("newclaim") : $("copy")).focus();
  });

  $("newclaim").addEventListener("click", function () {
    newClaim();
    render();
  });

  var fallbackCopy = function (text) {
    var t = document.createElement("textarea");
    t.value = text;
    t.setAttribute("readonly", "");
    t.style.position = "fixed";
    t.style.top = "-1000px";
    document.body.appendChild(t);
    t.select();
    var ok = false;
    try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
    document.body.removeChild(t);
    return ok;
  };

  $("copy").addEventListener("click", function () {
    var text = $("cmd").textContent;
    // On the button, as in the dashboard; the line beside it says it to a screen reader, and shows what went wrong
    var done = function (ok) {
      $("copied").textContent = ok ? "Copied" : "Copy did not work: select the command and copy it.";
      $("copied").className = ok ? "sr" : "small bad";
      if (!ok) return;
      $("copy").textContent = "Copied";
      setTimeout(function () {
        $("copy").textContent = "Copy";
        if ($("copied").className === "sr") $("copied").textContent = "";
      }, 2500);
    };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(fallbackCopy(text)); });
    } else {
      done(fallbackCopy(text));
    }
  });

  syncSegs();
  syncAnswers();
})();
