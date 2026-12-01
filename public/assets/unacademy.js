/* Unacademy page — launch interest only. The platform is not live yet,
   so this page makes exactly one promise it can keep: remember that
   this student wants Unacademy, on this device, without any account. */

const KEY = "arsvibe.unacademy.interest";

const btn = document.getElementById("uaInterestBtn");
const msg = document.getElementById("uaInterestMsg");

function paint() {
  let on = false;
  try {
    on = localStorage.getItem(KEY) === "1";
  } catch {
    on = false;
  }
  if (btn) btn.textContent = on ? "✓ Interest saved — notify on launch" : "🔔 Launch par notify karo";
  if (msg) msg.hidden = !on;
}

if (btn) {
  btn.addEventListener("click", () => {
    let on = false;
    try {
      on = localStorage.getItem(KEY) === "1";
      if (on) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, "1");
    } catch {
      /* storage unavailable: the page still reads fine */
    }
    paint();
  });
}

paint();
