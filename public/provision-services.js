/**
 * "Provision JFrog Services" entry point: one button that opens a small chooser with the two
 * services. The choices are the existing #provision-open-btn (Artifactory) and #xray-open-btn (Xray),
 * so provision.js / xray.js keep opening their own dialogs exactly as before.
 */
const $ = (id) => document.getElementById(id);

const openBtn = $("provision-services-btn");
const backdrop = $("modal-provision-services-backdrop");
const closeX = $("provision-services-close-x");
const note = $("provision-services-note");
const choices = [$("provision-open-btn"), $("xray-open-btn")].filter(Boolean);

function closeChooser() {
  if (backdrop) backdrop.hidden = true;
}

function openChooser() {
  if (!backdrop) return;
  // provision.js / xray.js disable their button when the server has provisioning turned off.
  const allDisabled = choices.length > 0 && choices.every((b) => b.disabled);
  if (note) note.hidden = !allDisabled;
  backdrop.hidden = false;
  choices.find((b) => !b.disabled)?.focus();
}

openBtn?.addEventListener("click", openChooser);
closeX?.addEventListener("click", closeChooser);
backdrop?.addEventListener("click", (e) => {
  if (e.target === backdrop) closeChooser();
});
// The service dialog itself is opened by provision.js / xray.js; this just gets the chooser out of the way.
for (const b of choices) b.addEventListener("click", closeChooser);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && backdrop && !backdrop.hidden) closeChooser();
});
