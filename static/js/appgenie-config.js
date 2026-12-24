// AppGenie runtime config.
//
// Only the build-server proxy URL lives here. The Google client ID is
// baked into appgenie-drive.js in encoded form, never plain text here.
window.AppGenieConfig = {
  // Build-server proxy URL (the Cloudflare Worker in hf-buildserver/proxy).
  // The password for the build server lives in the proxy, never here.
  // Leave it empty and Build answers with a clear "no build server
  // configured" message; everything else still works.
  BUILD_PROXY_URL: "https://riaddeveloper-appgenie-build.hf.space"
};
