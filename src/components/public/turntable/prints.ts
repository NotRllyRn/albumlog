import { texture } from "./shapes";

/** Original two-ink landscape print used both on the review pressing and on missing covers. */
export function landscape(edition: "house" | "moss" | "night" = "house") {
  const night = edition === "night";
  return texture(512, 512, c => {
    const pink = night ? "#9395c4" : "#e99f75";
    const dark = night ? "#29314c" : "#174b46";
    c.fillStyle = "#ffe8ba";
    c.fillRect(0, 0, 512, 512);
    c.save();
    c.beginPath(); c.rect(18, 18, 476, 447); c.clip();
    c.fillStyle = pink; c.fillRect(18, 18, 476, 447);
    c.fillStyle = "#ffde9b";
    c.beginPath(); c.arc(356, 179, 79, 0, Math.PI * 2); c.fill();
    for (const [y, color, offset] of [[275, "#ce7956", 20], [300, "#a6ad79", -40], [330, "#55877c", 60], [371, dark, 0]] as const) {
      c.beginPath();
      c.moveTo(-50, y);
      c.bezierCurveTo(100, y - 112 + offset, 213, y + 77, 337, y - 32);
      c.quadraticCurveTo(424, y - 91, 544, y - 19);
      c.lineTo(544, 512); c.lineTo(-50, 512); c.closePath();
      c.fillStyle = color; c.fill();
    }
    c.strokeStyle = "#eac99b"; c.lineWidth = 1.8;
    for (let i = 0; i < 6; i++) {
      c.beginPath(); c.moveTo(-30, 392 + i * 10);
      c.bezierCurveTo(94, 334 + i * 10, 203, 440 + i * 10, 310, 359 + i * 12); c.stroke();
    }
    c.fillStyle = dark;
    for (const [x, y, s] of [[365, 318, 0.88], [401, 306, 1.13], [442, 307, 0.66], [56, 315, 0.56]]) {
      c.save(); c.translate(x, y); c.scale(s, s);
      c.fillRect(-3, -12, 6, 32);
      for (let i = 0; i < 3; i++) {
        c.beginPath(); c.moveTo(0, -76 + 15 * i); c.lineTo(12 + 6 * i, -40 + 16 * i);
        c.quadraticCurveTo(0, -32 + 16 * i, -12 - 6 * i, -40 + 16 * i); c.fill();
      }
      c.restore();
    }
    c.fillStyle = dark; c.font = "bold 62px Georgia, serif";
    c.fillText(night ? "Night Swim" : edition === "moss" ? "Moss Radio" : "albumlog", 36, 93);
    c.restore();
    c.fillStyle = dark; c.font = "bold 14px monospace";
    c.fillText(night ? "MOONRISE SESSIONS" : edition === "moss" ? "WOODLAND SESSIONS" : "HOUSE SLEEVE", 20, 491);
    c.textAlign = "right"; c.fillText("33⅓  /  STEREO", 492, 491);
    // Fine dry ink grain, seeded so captured frames match across reloads.
    let seed = 31;
    for (let i = 0; i < 8800; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      c.fillStyle = i % 2 ? "#ffffff17" : "#3e352518";
      c.fillRect(seed & 511, (seed >>> 13) & 511, 1 + (i % 2), 1);
    }
  });
}

export function oakGrain() {
  return texture(512, 128, c => {
    c.fillStyle = "#bf8965"; c.fillRect(0, 0, 512, 128);
    for (let i = 0; i < 64; i++) {
      c.lineWidth = i % 3 === 0 ? 0.9 : 0.55;
      c.strokeStyle = i % 2 ? "#8d59382a" : "#fce2b733";
      const y = i * 2.05 + 1.21 * Math.sin(i * 2.41);
      c.beginPath(); c.moveTo(0, y);
      c.bezierCurveTo(115, y - 4, 186, y + 7 * Math.sin(i * 0.21), 276, y + 1);
      c.bezierCurveTo(348, y - 5, 410, y + 3, 512, y); c.stroke();
    }
  });
}

export function pressing() {
  return texture(512, 512, c => {
    c.fillStyle = "#1b202b"; c.fillRect(0, 0, 512, 512);
    const sheen = c.createConicGradient(0.42, 256, 256);
    for (const [stop, color] of [[0, "#22212a"], [0.12, "#353742"], [0.2, "#555561"], [0.29, "#282934"],
      [0.45, "#1c2027"], [0.62, "#313742"], [0.7, "#4c4f5a"], [0.79, "#252934"], [1, "#22212a"]] as const) {
      sheen.addColorStop(stop, color);
    }
    c.fillStyle = sheen; c.fillRect(0, 0, 512, 512);
    for (let r = 76; r < 256; r += 2.6) {
      c.beginPath(); c.arc(256, 256, r, 0, Math.PI * 2);
      c.lineWidth = r % 31 < 3 ? 2.1 : 0.7; c.strokeStyle = "#151920aa"; c.stroke();
    }
  });
}
