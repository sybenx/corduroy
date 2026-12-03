// The landing page at /welcome: open the map, get the Android app.

export function Welcome() {
  return (
    <main class="welcome">
      <div class="welcome-art" aria-hidden="true">
        <svg viewBox="0 0 400 220" preserveAspectRatio="xMidYMid slice">
          <path d="M0 170 L90 70 L140 120 L210 40 L300 140 L340 100 L400 150 L400 220 L0 220Z" fill="#fff" />
          <path d="M0 170 L90 70 L140 120 L210 40 L300 140 L340 100 L400 150" fill="none" stroke="#cfd5dd" stroke-width="1.5" />
          <path d="M210 44 C200 80 230 100 214 130 S190 170 205 200" fill="none" stroke="#3EC6FF" stroke-width="4" stroke-linecap="round" />
          <path d="M92 74 C110 100 96 130 120 150 S140 185 128 205" fill="none" stroke="#FF6A1F" stroke-width="4" stroke-linecap="round" />
          <path d="M300 142 C290 160 315 175 300 205" fill="none" stroke="#30a46c" stroke-width="4" stroke-linecap="round" />
          <circle cx="214" cy="130" r="9" fill="#3EC6FF" stroke="#fff" stroke-width="3" />
          <circle cx="120" cy="150" r="9" fill="#FF6A1F" stroke="#fff" stroke-width="3" />
          <circle cx="300" cy="175" r="9" fill="#30a46c" stroke="#fff" stroke-width="3" />
        </svg>
      </div>
      <div class="welcome-body">
        <img src="/icons/icon-large.svg" alt="" width="64" height="64" class="welcome-icon" />
        <h1>Hesh</h1>
        <p class="welcome-lede">See where everyone is on the mountain, right now. Replay the day with photos, videos and chat right where they happened.</p>
        <a class="btn primary big" href="/">Open the live map</a>
        <a class="btn big" href="/corduroy.apk" download="Hesh.apk">Get the Android app</a>
        <ol class="steps" aria-label="Installing on Android">
          <li>Tap <b>Get the Android app</b>.</li>
          <li>Open <b>Hesh.apk</b> when it finishes downloading.</li>
          <li>If your phone asks, allow installs from this browser.</li>
          <li>Tap <b>Install</b>. Hesh shows up with your other apps.</li>
          <li>If Play Protect asks, tap <b>Install anyway</b>.</li>
        </ol>
        <p class="welcome-ios">Talk to Aaron for iPhone</p>
      </div>
    </main>
  );
}
