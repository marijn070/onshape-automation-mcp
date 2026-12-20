#!/usr/bin/env node
// login-onshape.js — log into cad.onshape.com in dd-chrome via CDP (9222).
// Reads .env from the project root; the password is never printed.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const CDP = "http://127.0.0.1:9222";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENV_PATH = join(ROOT, ".env");

function readEnv() {
  const text = readFileSync(ENV_PATH, "utf8");
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(login|password)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  if (!out.login || !out.password) throw new Error("login/password missing from .env");
  return out;
}

async function pages() {
  const r = await fetch(`${CDP}/json/list`);
  return (await r.json()).filter(t => t.type === "page");
}

async function evalIn(wsUrl, expression, { awaitPromise = true, timeout = 45000 } = {}) {
  const ws = new WebSocket(wsUrl);
  const id = Math.floor(Math.random() * 1e9);
  const to = setTimeout(() => { try { ws.close(); } catch {}; throw new Error("eval timeout"); }, timeout);
  return new Promise((resolve, reject) => {
    ws.onopen = () => ws.send(JSON.stringify({
      id, method: "Runtime.evaluate",
      params: { expression, awaitPromise, returnByValue: true },
    }));
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.id !== id) return;
      clearTimeout(to); try { ws.close(); } catch {}
      if (m.error) return reject(new Error(m.error.message));
      const v = m.result?.result?.value;
      resolve(v !== undefined ? v : (m.result?.result ?? m.result));
    };
    ws.onerror = (e) => { clearTimeout(to); reject(new Error("ws error " + (e?.message || ""))); };
  });
}

const JS_SET_NATIVE = `
  function setNative(el, val) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(proto.prototype, 'value').set.call(el, val);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
`;

const JS_FILL_EMAIL = `
  (function(){
    ${JS_SET_NATIVE}
    const input = document.querySelector('input[type=email], input[type=text], input[name=username], input[name=email]');
    if (!input) return 'NO_INPUT';
    setNative(input, ${"EMAIL_PLACEHOLDER"});
    return 'email_filled';
  })()
`;

const JS_CLICK_CONTINUE = `
  (function(){
    const btn = [...document.querySelectorAll('button, a[role=button]')].find(b => /continue|sign in|submit/i.test(b.textContent) && !/another/i.test(b.textContent));
    if (!btn) return 'NO_BUTTON';
    btn.click(); return 'clicked:' + btn.textContent.trim();
  })()
`;

const JS_FILL_PASSWORD = `
  (function(){
    ${JS_SET_NATIVE}
    const pwd = document.querySelector('input[type=password]');
    if (!pwd) return 'NO_PASSWORD_FIELD';
    setNative(pwd, ${"PASSWORD_PLACEHOLDER"});
    return 'password_filled';
  })()
`;

(async () => {
  const { login, password } = readEnv();

  let tabs = await pages();
  let tab = tabs.find(t => t.url.includes("cad.onshape.com"));
  if (!tab) {
    const r = await fetch(`${CDP}/json/new?https://cad.onshape.com/signin`, { method: "PUT" });
    tab = await r.json();
    await new Promise(r => setTimeout(r, 8000));
    tabs = await pages();
    tab = tabs.find(t => t.url.includes("cad.onshape.com")) || tab;
    if (!tab) throw new Error("new tab not found");
  }
  console.log("tab:", (tab.title || "").slice(0, 60), "|", tab.url.slice(0, 100));

  if (!tab.url.includes("/signin") && !tab.url.includes("/documents")) {
    await evalIn(tab.webSocketDebuggerUrl, `location.href = 'https://cad.onshape.com/signin'`);
    await new Promise(r => setTimeout(r, 6000));
    tabs = await pages();
    tab = tabs.find(t => t.url.includes("cad.onshape.com")) || tab;
  }
  console.log("now:", tab.url.slice(0, 100));

  if (tab.url.includes("/documents")) {
    console.log("ALREADY LOGGED IN at", tab.url);
    return;
  }

  // Step 1: email
  const emailExpr = JS_FILL_EMAIL.replace("EMAIL_PLACEHOLDER", JSON.stringify(login));
  const step1 = await evalIn(tab.webSocketDebuggerUrl, emailExpr);
  console.log("step1 (email):", step1);
  if (step1 !== "email_filled") throw new Error("email field did not take: " + step1);

  // Click continue/submit
  const step1b = await evalIn(tab.webSocketDebuggerUrl, JS_CLICK_CONTINUE);
  console.log("step1b (click):", step1b);
  await new Promise(r => setTimeout(r, 6000));

  // Step 2: password (if a password field appears)
  const pwPresence = await evalIn(tab.webSocketDebuggerUrl, `(function(){ return document.querySelector('input[type=password]') ? 'password_field_present' : 'no_password_field'; })()`);
  console.log("step2 (password field):", pwPresence);

  if (pwPresence === "password_field_present") {
    const pwExpr = JS_FILL_PASSWORD.replace("PASSWORD_PLACEHOLDER", JSON.stringify(password));
    const step2 = await evalIn(tab.webSocketDebuggerUrl, pwExpr);
    console.log("step2 (password):", step2);
    if (step2 !== "password_filled") throw new Error("password field did not take: " + step2);

    const step2b = await evalIn(tab.webSocketDebuggerUrl, JS_CLICK_CONTINUE);
    console.log("step2b (click):", step2b);
    await new Promise(r => setTimeout(r, 9000));
  }

  // Verify final state
  const after = await evalIn(tab.webSocketDebuggerUrl, `(function(){ return { href: location.href, title: document.title }; })()`);
  console.log("final:", after.href, "| title:", (after.title || "").slice(0, 60));
  if (after.href.includes("/documents")) {
    console.log("SUCCESS: logged in");
  } else {
    console.log("NOT VERIFIED — still at:", after.href);
  }
})().catch(e => { console.error("ERROR:", e.message); process.exit(1); });
