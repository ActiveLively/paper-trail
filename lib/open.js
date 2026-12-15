// Open a link in the reader's own browser: the operating system's default one,
// or the application named in PAPERTRAIL_BROWSER (for example "Firefox").
//
// The page asks the server to do this because the server runs on the reader's
// machine and can hand a link to the system, whereas a link clicked inside an
// embedded browser pane just opens there.

import { spawn } from "node:child_process";

function command(url) {
  const app = (process.env.PAPERTRAIL_BROWSER || "").trim();
  if (process.platform === "darwin") return ["open", app ? ["-a", app, url] : [url]];
  if (process.platform === "win32") return app ? [app, [url]] : ["rundll32", ["url.dll,FileProtocolHandler", url]];
  return app ? [app, [url]] : ["xdg-open", [url]];
}

/**
 * @param {string} rawUrl an http(s) link
 * @returns {Promise<void>} resolves once the system has accepted the link
 */
export function openInBrowser(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl));
  } catch {
    return Promise.reject(Object.assign(new Error("That isn't a valid link."), { status: 400 }));
  }
  // Web links only: never files, scripts or other URL schemes.
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return Promise.reject(Object.assign(new Error("Only web links can be opened."), { status: 400 }));
  }
  const [program, args] = command(url.href);
  return new Promise((resolve, reject) => {
    // Arguments go to the program directly, with no shell in between to interpret them.
    const child = spawn(program, args, { stdio: "ignore", detached: process.platform !== "darwin" });
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      err ? reject(err) : resolve();
    };
    child.on("error", (err) => done(new Error(`Couldn't start the browser: ${err.message}`)));
    // macOS's `open` exits straight away and reports failure (an unknown app name, say) in its exit code.
    child.on("close", (code) => done(code === 0 ? null : new Error(`The system couldn't open the link (exit code ${code}).`)));
    if (process.platform !== "darwin") {
      child.on("spawn", () => {
        child.unref();
        done(null);
      });
    }
  });
}
