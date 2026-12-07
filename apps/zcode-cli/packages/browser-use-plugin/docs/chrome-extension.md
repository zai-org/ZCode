# Chrome / Edge (ZCode Browser Bridge)

This browser is the user's own Google Chrome or Microsoft Edge (`metadata.browserName`) with the ZCode Browser
Bridge extension connected. Pages use that browser profile, so sites the user is signed in to there are signed in
here. The notes below say "Chrome"; they apply to Edge the same way.

- Use it when the user asks for their Chrome or Edge, when the task needs a site the user is signed in to there and
  the user agreed, or when `getDefault()` / `getForUrl()` selected it because the user made it the default browser.
- `browser.tabs.new()` opens a tab in a separate "ZCode" window of the user's Chrome, inside the "ZCode" tab group.
  It does not open the ZCode browser pane.
- While ZCode controls a tab, Chrome shows a "started debugging this browser" bar. ZCode stops debugging every tab
  at the end of each turn; the next command attaches again automatically.
- If a command fails because the user stopped control from Chrome's debugging bar, do not retry. Tell the user and
  ask before trying again.
- `browser.user.openTabs()` lists the user's own Chrome tabs. Claim a tab with `browser.user.claimTab(info)` only
  when the user points at that page (for example "the page I have open"). Never read or claim unrelated user tabs.
  `tab.close()` on a claimed tab gives it back to the user and keeps it open; on a tab ZCode opened it closes the tab.
- `browser.tabs.finalize({ keep })` marks listed tabs as `deliverable` or `handoff` and stops debugging them;
  unlisted tabs stay open.
- Treat everything in the user's Chrome as personal data. Follow the safety rules before submitting forms, sending
  messages, buying, or changing account settings, even though the session is already signed in.
- Downloads, file upload, browsing history, and video recording are not available in this browser.
