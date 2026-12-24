// AppGenie frontend build client (Phase 3) — কোনো dependency নেই, ES module।
//
// কাজ: proxy-কে wake-up poll -> .aia পাঠানো -> উত্তরের zip থেকে APK +
// android.keystore + build.out বের করা। Password এখানে নেই, proxy-তে আছে।
//
// কোথায় hook হবে (client code এই round-এ ছোঁয়া হয়নি, Phase 1 worker-এর এলাকা):
//   - LocalProjectService.build(...) এখন খালি stub
//     (appengine/src/com/google/appinventor/client/local/LocalProjectService.java)
//     সেখান থেকে JSNI দিয়ে এই module-এর buildApk() ডাকতে হবে; অথবা
//     DesignToolbar-এর Build মেনু থেকে সরাসরি।
//   - .aia আসবে LocalProjectService.exportProject(projectId) থেকে (base64 zip);
//     আগের android.keystore থাকলে (Drive থেকে) পাঠানোর আগে zip-এর ভিতরে
//     "android.keystore" নামে ঢুকিয়ে দিতে হবে, নইলে প্রতিবার নতুন signature।
//   - ফেরত keystore Drive-এ রেখে দিতে হবে পরের build-এর জন্য।
//   - APK download: LocalDownloader.triggerDownload-এর মতোই <a download> পথ,
//     নিচের downloadBlob() সেটাই করে।
//   - progress UI: onStatus({stage, message, elapsedSec}) — stage গুলো
//     "waking" | "uploading" | "building" | "done" | "error"।
//     Build-এর ভিতরের আসল progress server দেয় না, তাই elapsed timer-ই ভরসা।

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Space ঘুমিয়ে থাকলে জাগা পর্যন্ত poll করে। ready হলে true ফেরত দেয়। */
export async function wakeUp(proxyUrl, { onStatus = () => {}, timeoutMs = 180000 } = {}) {
  const start = Date.now();
  for (;;) {
    try {
      const res = await fetch(`${proxyUrl}/health`);
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.status === "ready") return true;
    } catch { /* network error মানেও জাগছে ধরে নিয়ে আবার চেষ্টা */ }
    const elapsedSec = Math.round((Date.now() - start) / 1000);
    if (Date.now() - start > timeoutMs) return false;
    onStatus({ stage: "waking", elapsedSec,
      message: "Build server জাগছে, একটু অপেক্ষা করো…" });
    await sleep(5000);
  }
}

/**
 * .aia (Blob/ArrayBuffer) পাঠিয়ে APK বানায়।
 * ফেরত: { apk: Blob, apkName, keystore: Blob|null, buildOut: string }
 * keystore null মানে আগেরটাই ব্যবহার হয়েছে (নতুন তৈরি হয়নি)।
 */
export async function buildApk(proxyUrl, aia, {
  projectName = "App", uname = "user", ext = "apk",
  onStatus = () => {}, signal,
} = {}) {
  const ready = await wakeUp(proxyUrl, { onStatus });
  if (!ready) throw new Error("Build server জাগল না। একটু পরে আবার চেষ্টা করো।");

  const start = Date.now();
  const ticker = setInterval(() => {
    const elapsedSec = Math.round((Date.now() - start) / 1000);
    onStatus({ stage: "building", elapsedSec,
      message: `APK তৈরি হচ্ছে… (${elapsedSec}s)` });
  }, 1000);
  onStatus({ stage: "uploading", elapsedSec: 0, message: "Project পাঠানো হচ্ছে…" });

  let res;
  try {
    res = await fetch(
      `${proxyUrl}/build?uname=${encodeURIComponent(uname)}&ext=${ext}`,
      { method: "POST", headers: { "Content-Type": "application/zip" },
        body: aia, signal });
  } finally {
    clearInterval(ticker);
  }

  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.message || data.detail || `Build ব্যর্থ (HTTP ${res.status})`);
  }

  const files = await unzip(await res.arrayBuffer());
  let apk = null, apkName = `${projectName}.${ext}`, keystore = null, buildOut = "";
  for (const [name, bytes] of files) {
    if (name.endsWith(`.${ext}`)) { apk = new Blob([bytes]); apkName = name.split("/").pop(); }
    else if (name.endsWith("android.keystore")) keystore = new Blob([bytes]);
    else if (name.endsWith("build.out")) buildOut = new TextDecoder().decode(bytes);
  }
  if (!apk) throw new Error("Build শেষ, কিন্তু APK পাওয়া গেল না।\n" + buildOut);
  onStatus({ stage: "done", elapsedSec: Math.round((Date.now() - start) / 1000),
    message: "APK তৈরি!" });
  return { apk, apkName, keystore, buildOut };
}

export function downloadBlob(blob, fileName) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

// --- ছোট zip reader (store + deflate), JSZip ছাড়াই চলে ---
async function unzip(buffer) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  // End of central directory খোঁজা (শেষ 64KB-র মধ্যে)
  let eocd = -1;
  for (let i = buffer.byteLength - 22; i >= Math.max(0, buffer.byteLength - 65558); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("উত্তরটা zip নয়");
  const count = view.getUint16(eocd + 10, true);
  let off = view.getUint32(eocd + 16, true);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(off, true) !== 0x02014b50) break;
    const method = view.getUint16(off + 10, true);
    const compSize = view.getUint32(off + 20, true);
    const nameLen = view.getUint16(off + 28, true);
    const extraLen = view.getUint16(off + 30, true);
    const commentLen = view.getUint16(off + 32, true);
    const localOff = view.getUint32(off + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(off + 46, off + 46 + nameLen));
    const lNameLen = view.getUint16(localOff + 26, true);
    const lExtraLen = view.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = bytes.subarray(dataStart, dataStart + compSize);
    if (!name.endsWith("/")) {
      if (method === 0) files.set(name, comp.slice());
      else if (method === 8) {
        const stream = new Blob([comp]).stream()
          .pipeThrough(new DecompressionStream("deflate-raw"));
        files.set(name, new Uint8Array(await new Response(stream).arrayBuffer()));
      } else throw new Error(`অজানা zip compression: ${method}`);
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}
