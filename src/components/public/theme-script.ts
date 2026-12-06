// Plain module (no "use client") so the server root layout can inline the script string.
export const themeStorageKey = "albumlog-theme";

/** Runs before first paint so the saved theme never flashes. */
export const themeInitScript = `(function(){try{var t=localStorage.getItem("${themeStorageKey}");` +
  `if(t!=="light"&&t!=="dark")t=matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";` +
  `document.documentElement.dataset.theme=t}catch(e){}})()`;
