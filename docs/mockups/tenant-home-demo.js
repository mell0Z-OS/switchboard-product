/* Mockup only: pretends the hub polled and the numbers moved, so the
   re-scramble can be seen. Not part of the page. */
(function () {
  var head = document.getElementById("h-needs");
  if (!head) return;
  // the owner signs one thing off: 3 -> 2, only the digit should tumble
  setTimeout(function () { head.textContent = "Needs you · 2"; }, 2600);
  // a poll redraws the same words a second later: nothing should move
  setTimeout(function () { head.textContent = "Needs you · 2"; }, 3800);
})();
