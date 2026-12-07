export function hardenGuestPreferences(preferences: Electron.WebPreferences): Electron.WebPreferences {
  preferences.nodeIntegration = false;
  preferences.nodeIntegrationInSubFrames = false;
  preferences.contextIsolation = true;
  preferences.sandbox = true;
  preferences.focusOnNavigation = false;
  preferences.webviewTag = false;
  preferences.webSecurity = true;
  delete preferences.enableBlinkFeatures;
  return preferences;
}
