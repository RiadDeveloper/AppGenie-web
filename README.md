# AppGenie (web)

The browser-only build of AppGenie, served as a static site:

https://riaddeveloper.github.io/AppGenie-web/

Projects live in your browser (IndexedDB), with optional Google Drive
sync, and APK builds go to a build-server proxy. This repository holds
only the compiled output of that site - `index.html`, the compiled
designer under `ode/`, and static assets under `static/`. There is no
source code here.

Runtime settings are in `static/js/appgenie-config.js` (Google client
ID and build proxy URL). Both are public identifiers, not secrets.
