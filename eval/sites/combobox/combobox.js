// A small autocomplete picker. `filterOn` is the event that refreshes the suggestions:
// "input" (modern widgets) or "keyup" (older jQuery-style widgets, which never see
// programmatic value changes or insertText, only real key presses).
// The field only counts once a suggestion is chosen (click, or arrow keys + Enter):
// that sets the hidden value. Editing the text again clears it.
function makePicker(opts) {
  var input = document.getElementById(opts.input);
  var hidden = document.getElementById(opts.hidden);
  var list = document.createElement("ul");
  list.className = "suggest"; list.setAttribute("role", "listbox"); list.id = opts.input + "-list";
  input.setAttribute("role", "combobox"); input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", list.id); input.setAttribute("aria-expanded", "false"); input.setAttribute("autocomplete", "off");
  input.parentNode.insertBefore(list, input.nextSibling);
  var shown = [], active = -1, lastText = null;
  function close() { list.innerHTML = ""; list.style.display = "none"; shown = []; active = -1; input.setAttribute("aria-expanded", "false"); }
  function choose(item) { input.value = opts.label(item); hidden.value = item.id; lastText = input.value; close(); if (opts.onChoose) opts.onChoose(item); }
  function paint() {
    list.innerHTML = "";
    shown.forEach(function (item, i) {
      var li = document.createElement("li");
      li.setAttribute("role", "option"); li.id = opts.input + "-opt-" + i;
      li.textContent = opts.label(item);
      if (i === active) { li.className = "active"; li.setAttribute("aria-selected", "true"); }
      // mousedown for real clicks (before the input blurs); click for scripted el.click().
      li.addEventListener("mousedown", function (e) { e.preventDefault(); choose(item); });
      li.addEventListener("click", function () { choose(item); });
      list.appendChild(li);
    });
    list.style.display = shown.length ? "block" : "none";
    input.setAttribute("aria-expanded", shown.length ? "true" : "false");
  }
  function refresh() {
    if (input.value === lastText) return;
    lastText = input.value;
    hidden.value = "";
    var q = input.value.trim().toLowerCase();
    if (q.length < 1) { close(); return; }
    shown = opts.items.filter(function (it) { return opts.label(it).toLowerCase().indexOf(q) !== -1; }).slice(0, 8);
    active = -1; paint();
  }
  input.addEventListener(opts.filterOn, function (e) {
    if (e.type === "keyup" && ["ArrowDown", "ArrowUp", "Enter", "Escape", "Tab"].indexOf(e.key) !== -1) return;
    refresh();
  });
  input.addEventListener("keydown", function (e) {
    if (!shown.length) return;
    if (e.key === "ArrowDown") { active = Math.min(shown.length - 1, active + 1); paint(); e.preventDefault(); }
    else if (e.key === "ArrowUp") { active = Math.max(0, active - 1); paint(); e.preventDefault(); }
    else if (e.key === "Enter") { if (active >= 0) { choose(shown[active]); } e.preventDefault(); }
    else if (e.key === "Escape") close();
  });
  input.addEventListener("blur", function () { setTimeout(close, 150); });
  close();
}
