// studioLink.js (fork): the studio's way into the remix editor.
//
// The Remix button on the Sections bar opens static/remix.html for the song
// open in the studio. Its own module, loaded by index.html, so main.js and the
// sections code stay as upstream has them.

import { currentJobId } from "../state.js";

const btn = document.getElementById("sectionsRemixBtn");
if (btn) {
  btn.style.textDecoration = "none";
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    if (!currentJobId) return;
    window.location.href = `/remix.html?job=${encodeURIComponent(currentJobId)}`;
  });
}
