// The popup only shows the connection status and holds no state; all data comes from the service worker.
const message = (key, substitutions) => chrome.i18n.getMessage(key, substitutions) || key;

for (const element of document.querySelectorAll("[data-i18n]")) {
  element.textContent = message(element.dataset.i18n);
}

async function render() {
  const status = await chrome.runtime.sendMessage({ type: "zcode-bridge-status" });
  const links = Array.isArray(status?.links) ? status.links : [];
  const open = links.filter((link) => link.state === "open");
  const connecting = links.some((link) => link.state === "probing" || link.state === "connecting");
  const statusElement = document.getElementById("status");
  statusElement.dataset.state = open.length > 0 ? "open" : "idle";
  statusElement.textContent =
    open.length > 0
      ? message("statusConnected")
      : connecting
        ? message("statusConnecting")
        : message("statusDisconnected");
  document.getElementById("tabs").textContent = message("controlledTabs", [
    String(status?.controlledTabs ?? 0),
  ]);
}

document.getElementById("reconnect").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "zcode-bridge-reconnect" });
  setTimeout(() => void render(), 1_500);
});

void render();
