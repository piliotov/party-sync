# Party Sync for iPhone (host)

Shares whatever the iPhone is playing (Spotify, YouTube, …) with every phone in the room.
It uses a screen-broadcast extension (ReplayKit): iOS hands the extension the audio of all apps,
the extension encodes it to Opus and streams it to the server, and the other phones play it in sync
in their browser.

Apple Music can't be shared: iOS removes copy-protected audio from broadcasts.

## Install with SideStore (free, stays installed)

SideStore re-signs the app on the iPhone in the background, so it never expires and no computer is
needed after the first setup.

1. On the iPhone: install **LocalDevVPN** from the App Store and connect it.
2. On a computer (Windows/Mac/Linux): install **iloader** (Windows also needs iTunes from Apple),
   plug in the iPhone and use it to install SideStore. Follow docs.sidestore.io.
3. On the iPhone: Settings → Privacy & Security → **Developer Mode** on.
4. In SideStore → Sources → **+** → add
   `https://raw.githubusercontent.com/piliotov/party-sync/sidestore/source.json`, then install Party Sync.
   (Or download `PartySync.ipa` from the ios-latest release and install it with SideStore's + button.)

Keep LocalDevVPN connected and be on Wi-Fi now and then, so SideStore can refresh in the background.
A free Apple ID allows 3 active apps *including extensions*: SideStore + Party Sync + its broadcast
extension use all 3.

## Install from Xcode instead (free Apple ID, needs a Mac once a week)

1. On the Mac: `git clone https://github.com/piliotov/party-sync` (or download `PartySync-iOS.zip`
   from the **ios-latest** release, which already contains the Xcode project).
2. If you cloned: `cd party-sync/ios && brew install xcodegen && xcodegen`.
3. Open `PartySync.xcodeproj` in Xcode.
4. Select the **PartySync** target → *Signing & Capabilities* → Team: your Apple ID (Personal Team).
   Do the same for the **Broadcast** target.
   If Xcode says the bundle ID is taken, change `com.piliotov.partysync.ios` in both targets
   (the extension must stay `<app id>.broadcast`).
5. Plug in the iPhone, pick it as the run destination, press Run.
6. On the iPhone: Settings → Privacy & Security → **Developer Mode** on (first time only), and
   Settings → General → VPN & Device Management → trust your Apple ID.

With a free Apple ID the app stops opening after 7 days; just press Run in Xcode again.

## Use

1. Open Party Sync → **Create room**. Other phones scan the QR code.
2. Tap the round broadcast button → **Start Broadcast**.
3. Play music in Spotify/YouTube. Stop from the red indicator at the top of the screen.

The server address is `PS_SERVER_URL` in `project.yml`.
