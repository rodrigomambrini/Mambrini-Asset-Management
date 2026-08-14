// Smoothly animates open/close for any <details> whose content is wrapped in .collapse-body.
// Falls back to native instant toggle if JS fails to load — <details> works either way.
document.querySelectorAll("details").forEach((details) => {
  const summary = details.querySelector("summary");
  const body = details.querySelector(".collapse-body");
  if (!summary || !body) return;

  summary.addEventListener("click", (e) => {
    e.preventDefault();
    if (details.classList.contains("animating")) return;
    details.open ? collapse(details, body) : expand(details, body);
  });
});

function expand(details, body) {
  details.classList.add("animating");
  details.open = true;
  body.style.height = "0px";
  const target = body.scrollHeight;
  requestAnimationFrame(() => {
    body.style.height = `${target}px`;
  });
  body.addEventListener("transitionend", function onEnd(e) {
    if (e.propertyName !== "height") return;
    body.style.height = "";
    details.classList.remove("animating");
    body.removeEventListener("transitionend", onEnd);
  });
}

function collapse(details, body) {
  details.classList.add("animating");
  body.style.height = `${body.scrollHeight}px`;
  requestAnimationFrame(() => {
    body.style.height = "0px";
  });
  body.addEventListener("transitionend", function onEnd(e) {
    if (e.propertyName !== "height") return;
    details.open = false;
    body.style.height = "";
    details.classList.remove("animating");
    body.removeEventListener("transitionend", onEnd);
  });
}
