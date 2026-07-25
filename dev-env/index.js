// ElChicle - bot de música para Discord
// Módulos: discord.js + DisTube (+ @distube/yt-dlp)
// Requisitos del host: ffmpeg y yt-dlp disponibles (o Python con módulo yt_dlp)

import http from "http";
import https from "https";
import fs from "fs";
import { execFile } from "child_process";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import { Client, GatewayIntentBits, PermissionFlagsBits, EmbedBuilder } from "discord.js";
import { DisTube } from "distube";
import ytdlp from "yt-dlp-exec";

// Cargar .env (para desarrollo local)
dotenv.config();

// Forzar entorno silencioso para yt-dlp/Python (previene 'Deprecated...' en stdout que rompe JSON)
process.env.PYTHONWARNINGS = process.env.PYTHONWARNINGS || "ignore"; // silencia DeprecationWarning
process.env.YTDL_NO_UPDATE = process.env.YTDL_NO_UPDATE || "1"; // evita auto-actualización
process.env.YT_DLP_NO_UPDATE = process.env.YT_DLP_NO_UPDATE || "1"; // equivalente para algunos empaques
process.env.YTDLP_DISABLE_DOWNLOAD = process.env.YTDLP_DISABLE_DOWNLOAD || "true"; // plugin: no descargar binario
process.env.PYTHONIOENCODING = process.env.PYTHONIOENCODING || "utf-8"; // asegura encoding consistente
process.env.LANG = process.env.LANG || "C.UTF-8";
process.env.LC_ALL = process.env.LC_ALL || "C.UTF-8";

// Configuraciones específicas para evitar opciones deprecadas
// NO establecer YT_DLP_NO_CALL_HOME - está deprecado en yt-dlp
process.env.YT_DLP_EXTRACT_FLAT = process.env.YT_DLP_EXTRACT_FLAT || "false";
process.env.YT_DLP_IGNORE_ERRORS = process.env.YT_DLP_IGNORE_ERRORS || "true";
process.env.YT_DLP_NO_WARNINGS = process.env.YT_DLP_NO_WARNINGS || "true";

// Cache para no validar cookies múltiples veces (DEBE estar antes de downloadCookies)
let cookiesValidationCache = { path: null, isValid: false, checked: false };
// Índice rotatorio para descargar cookies desde múltiples URLS
let cookieDownloadIndex = 0;

function getCookieDownloadCandidates(url) {
  if (!url) return [];
  const candidates = [url];
  try {
    const u = new URL(url);
    // Si viene URL de GitHub web (blob/gist), intentar variantes raw automáticamente.
    if (u.hostname === "github.com") {
      candidates.push(url + (url.includes("?") ? "&raw=1" : "?raw=1"));
      if (u.pathname.includes("/blob/")) {
        const rawPath = u.pathname.replace("/blob/", "/");
        candidates.push(`https://raw.githubusercontent.com${rawPath}`);
      }
    }
    if (u.hostname === "gist.github.com") {
      candidates.push(url + (url.includes("?") ? "&raw=1" : "?raw=1"));
      candidates.push(url.replace("gist.github.com", "gist.githubusercontent.com") + "/raw");
    }
  } catch {}
  return [...new Set(candidates)];
}

function isLikelyHtml(content) {
  const head = String(content || "").slice(0, 1200).trimStart().toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html") || head.includes("<head>");
}

// Función para descargar cookies desde URL (soporta varias URLs y rotación)
async function downloadCookies() {
  const envList = process.env.YT_DLP_COOKIES_URLS || process.env.YT_DLP_COOKIES_URL;
  if (!envList) {
    console.log("⚠️  No se configuró YT_DLP_COOKIES_URL(S), continuando sin cookies");
    return false;
  }

  const urls = String(envList).split(/[,;\n\r]+/).map(s => s.trim()).filter(Boolean);
  if (!urls.length) {
    console.log("⚠️  No hay URLs válidas en YT_DLP_COOKIES_URLS/YT_DLP_COOKIES_URL");
    return false;
  }

  const cookiesPath = "/app/cookies/youtube.txt";
  const dir = path.dirname(cookiesPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  let lastError = null;
  const maxCycles = Math.max(1, urls.length);

  // Intentar cada URL en orden rotatorio con backoff exponencial
  for (let cycle = 0; cycle < maxCycles; cycle++) {
    const idx = (cookieDownloadIndex + cycle) % urls.length;
    const baseUrl = urls[idx];
    const candidates = getCookieDownloadCandidates(baseUrl);

    for (const candidateUrl of candidates) {
      try {
        console.log(`🍪 Descargando cookies desde: ${candidateUrl}`);
        await new Promise((resolve, reject) => {
          const file = fs.createWriteStream(cookiesPath);
          const request = https.get(candidateUrl, (response) => {
            if (response.statusCode === 200) {
              response.pipe(file);
              file.on("finish", () => { file.close(); resolve(); });
              file.on("error", (err) => { file.close(); reject(err); });
            } else {
              reject(new Error(`Status ${response.statusCode}`));
            }
          });
          request.on("error", reject);
          request.setTimeout(12000, () => { request.destroy(); reject(new Error("Timeout descargando cookies")); });
        });

        const content = fs.readFileSync(cookiesPath, "utf8");
        if (isLikelyHtml(content)) throw new Error("Se descargó HTML en lugar de cookies (URL no raw)");

        process.env.YT_DLP_COOKIES = cookiesPath;
        cookiesValidationCache = { checked: false, path: null, isValid: false };
        const isValid = validateCookiesFile(cookiesPath, true);
        cookiesValidationCache = { path: cookiesPath, isValid, checked: true };

        if (!isValid) throw new Error("Archivo descargado pero inválido para YouTube");

        const fileSize = fs.statSync(cookiesPath).size;
        console.log(`✅ Cookies descargadas y validadas (${fileSize} bytes) from ${candidateUrl}`);

        // Avanzar el índice rotatorio para la próxima descarga
        cookieDownloadIndex = (idx + 1) % urls.length;
        return true;
      } catch (err) {
        lastError = err;
        console.warn("⚠️  Falló descarga de cookies con URL:", candidateUrl, "-", err?.message || err);
      }
    }

    // Backoff exponencial antes de intentar la siguiente URL
    const backoffMs = Math.min(60 * 1000, Math.pow(2, cycle) * 1000);
    console.log(`⏳ Esperando ${backoffMs}ms antes del siguiente intento de cookies...`);
    await sleep(backoffMs);
  }

  // Si llegamos aquí, no se pudieron descargar cookies válidas
  delete process.env.YT_DLP_COOKIES;
  cookiesValidationCache = { path: null, isValid: false, checked: true };
  console.error("❌ No se pudieron descargar cookies válidas después de varios intentos:", lastError?.message || lastError);
  return false;
}

function validateCookiesFile(cookiesPath, verbose = true) {
  try {
    if (!cookiesPath || !fs.existsSync(cookiesPath)) {
      if (verbose) console.warn("⚠️  Cookies: archivo no encontrado:", cookiesPath);
      return false;
    }
    const content = fs.readFileSync(cookiesPath, "utf8");
    const lines = content.split(/\r?\n/);
    // Rechazar si es HTML
    if (isLikelyHtml(content)) {
      if (verbose) console.warn("⚠️  Cookies: el archivo parece HTML (URL incorrecta/no raw)");
      return false;
    }

    // Detectar líneas Netscape reales (tab-separated con 7 columnas) para YouTube.
    const dataLines = lines.filter(line => line.trim() && !line.startsWith("#"));
    const validCookieRows = dataLines.filter((line) => {
      const cols = line.split("\t");
      return cols.length >= 7 && /youtube\.com/i.test(cols[0]);
    });
    const hasYouTube = validCookieRows.length > 0;
    
    if (verbose) {
      if (!hasYouTube) console.warn("⚠️  Cookies: no se detectaron dominios de YouTube");
      if (hasYouTube) console.log("✅ Cookies: archivo válido con " + validCookieRows.length + " entradas útiles");
    }
    return hasYouTube;
  } catch (error) {
    if (verbose) console.error("❌ Cookies: error validando archivo:", error.message);
    return false;
  }
}

function getActiveCookiesPath() {
  const cookiesPath = process.env.YT_DLP_COOKIES;
  
  // Si no hay path configurado, retornar null
  if (!cookiesPath) return null;
  
  // Si ya fue validado este path, usar el cache
  if (cookiesValidationCache.checked && cookiesValidationCache.path === cookiesPath) {
    return cookiesValidationCache.isValid ? cookiesPath : null;
  }
  
  // Validar el archivo (sin verbose para no spamear logs)
  const isValid = validateCookiesFile(cookiesPath, false);
  
  // Guardar en cache
  cookiesValidationCache = { path: cookiesPath, isValid, checked: true };
  
  // Retornar el path si es válido, null si no
  return isValid ? cookiesPath : null;
}

let cookieRefreshInFlight = null;
let lastCookieRefreshAt = 0;
// Reduce cooldown so auth blocks trigger a refresh sooner (2 minutes)
const COOKIE_REFRESH_COOLDOWN_MS = 2 * 60 * 1000;

function isYouTubeAuthBlock(message) {
  const text = String(message || "");
  return /Sign in to confirm you're not a bot|Sign in to confirm you’re not a bot|confirm you're not a bot|confirm you’re not a bot|This video may be inappropriate for some users|confirm your age|age/i.test(text);
}

async function refreshCookiesIfNeeded(reason = "") {
  const cookiesUrl = process.env.YT_DLP_COOKIES_URL;
  if (!cookiesUrl) return false;

  if (cookieRefreshInFlight) return cookieRefreshInFlight;

  const now = Date.now();
  if (now - lastCookieRefreshAt < COOKIE_REFRESH_COOLDOWN_MS) {
    return false;
  }

  cookieRefreshInFlight = (async () => {
    lastCookieRefreshAt = now;
    try {
      console.log(`🔄 Refrescando cookies de YouTube${reason ? ` (${reason})` : ""}...`);
      const ok = await downloadCookies();
      if (!ok) return false;
      const active = getActiveCookiesPath();
      if (!active) return false;
      console.log(`✅ Cookies refrescadas y activas: ${active}`);
      return true;
    } catch (err) {
      console.error("❌ Error refrescando cookies:", err?.message || err);
      return false;
    } finally {
      cookieRefreshInFlight = null;
    }
  })();

  return cookieRefreshInFlight;
}

// Global error handlers to avoid silent exits
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Rejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err);
  
  // Si es un error de yt-dlp conocido, no matar el proceso
  if (err?.ytdlpError || (err?.message && err.message.includes("yt-dlp error:"))) {
    console.error("[yt-dlp error] No matando el proceso. Error:", err.message);
    if (err.originalOutput) {
      console.error("[yt-dlp output]", err.originalOutput.substring(0, 500));
    }
    return; // No re-throw, mantener el proceso vivo
  }
  
  // Para otros errores críticos, salir después de loguear
  if (err?.message && (err.message.includes("EADDRINUSE") || err.message.includes("MODULE_NOT_FOUND"))) {
    console.error("Error crítico detectado, saliendo...");
    process.exit(1);
  }
});
process.on("warning", (w) => {
  console.warn("Warning:", w?.stack || w);
});

// Health server
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    return res.end("OK");
  }
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Bot running");
}).listen(PORT, () => console.log(`HTTP server listening on ${PORT}`));

// Helpers
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ENQUEUE_DELAY_MS = 22000; // Delay antes de enqueue: YouTube rate limit (22s base)
const YT_DLP_BACKOFF_MS = 18000; // Backoff entre resolutiones de URLs (18s base)
const MAX_PLAY_RETRIES = 2; // Reducido para no martillar YouTube
const RETRY_DELAY_MS = 9000; // Delay entre reintentos (9s)
const PLAYLIST_DELAY_MS = 12000; // Delay después de expandir playlist (12s)
const YT_DLP_SOCKET_TIMEOUT = 50000; // Timeout 50s para yt-dlp (evita cuelgues)
const YT_DLP_REQUEST_TIMEOUT = 40000; // Timeout 40s para requests HTTP de yt-dlp

const isWindows = process.platform === "win32";
// Nota: ahora preferimos usar el binario incluido por yt-dlp-exec.
// PYTHON_CMD queda solo como fallback para entornos que lo requieran.
const PYTHON_CMD = process.env.PYTHON_CMD || (isWindows ? "py" : "python3");
const DEFAULT_FFMPEG = process.env.FFMPEG_PATH || (isWindows ? "ffmpeg" : "/usr/bin/ffmpeg");
const DEFAULT_YT_DLP_UA = process.env.YT_DLP_USER_AGENT || "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36";

// Small pool of realistic user-agents to rotate per-yt-dlp call. Can be extended with env or config.
const YT_DLP_USER_AGENTS = [
  DEFAULT_YT_DLP_UA,
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 13_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Safari/605.1.15",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:115.0) Gecko/20100101 Firefox/115.0"
];

function pickUserAgent() {
  try { return YT_DLP_USER_AGENTS[Math.floor(Math.random() * YT_DLP_USER_AGENTS.length)]; }
  catch { return DEFAULT_YT_DLP_UA; }
}

// Proxy pool: parse YT_DLP_PROXIES from env (comma,semicolon or newline separated). Example: http://user:pass@host:port
const cookieProxyList = (process.env.YT_DLP_PROXIES || "").split(/[,;\n\r]+/).map(s => s.trim()).filter(Boolean);
function pickProxy() {
  try {
    if (!cookieProxyList.length) return null;
    return cookieProxyList[Math.floor(Math.random() * cookieProxyList.length)];
  } catch { return null; }
}
// Usar un solo `player_client=web` estable para evitar que YouTube interprete
// la extracción como desde asistentes/voz. Evita combinaciones múltiples.
const YOUTUBE_PLAYER_CLIENTS = "youtube:player_client=web";
const YT_DLP_IMPERSONATE = process.env.YT_DLP_IMPERSONATE || "chrome";

const globalInterrupt = { enabled: false, guildId: null };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function isGuildInterrupted(guildId) {
  return !!(globalInterrupt.enabled && globalInterrupt.guildId === guildId);
}

function clearGuildInterrupt(guildId) {
  if (globalInterrupt.guildId === guildId) {
    globalInterrupt.enabled = false;
    globalInterrupt.guildId = null;
  }
}

// Agregar variabilidad aleatoria para parecer más humano (±20%)
const humanDelay = (baseMs) => {
  const variance = baseMs * 0.2;
  const randomOffset = (Math.random() * 2 - 1) * variance;
  return Math.floor(baseMs + randomOffset);
};

function execFilePromise(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, maxBuffer: 20 * 1024 * 1024, ...opts }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout);
    });
  });
}

function parseFirstJsonObject(text) {
  if (!text || typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {}
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const maybeJson = text.slice(firstBrace, lastBrace + 1);
    try {
      return JSON.parse(maybeJson);
    } catch {}
  }
  return null;
}

function getYtDlpCommandCandidates() {
  const candidates = [];
  if (process.env.YT_DLP_PATH) candidates.push(process.env.YT_DLP_PATH);
  if (!isWindows) candidates.push("/usr/local/bin/yt-dlp", "/usr/bin/yt-dlp", "yt-dlp");
  else candidates.push("yt-dlp.exe", "yt-dlp");
  return [...new Set(candidates.filter(Boolean))];
}

async function runYtDlpJson(args) {
  let lastErr;
  const authRegex = /Sign in to confirm you're not a bot|Sign in to confirm you’re not a bot|confirm you're not a bot|confirm you’re not a bot/i;

  // Try native binary candidates first
  for (const cmd of getYtDlpCommandCandidates()) {
    try {
      const out = await execFilePromise(cmd, args, {
        env: {
          ...process.env,
          PYTHONWARNINGS: "ignore",
          YTDL_NO_UPDATE: "1",
          YT_DLP_NO_UPDATE: "1"
        }
      });
      const parsed = parseFirstJsonObject(typeof out === "string" ? out : String(out || ""));
      if (!parsed) throw new Error("yt-dlp devolvió salida sin JSON válido");
      return parsed;
    } catch (err) {
      lastErr = err;
      // If it's an auth block, try rotating cookies and proxies before giving up
      const msg = err && (err.message || String(err));
      if (msg && authRegex.test(msg)) {
        console.warn('[YtDlp] Detected auth block, attempting cookie rotation and proxy retries');
        // Attempt several cycles of cookie rotation + proxy trials
        const maxCycles = Math.max(1, (process.env.YT_DLP_COOKIES_URLS || process.env.YT_DLP_COOKIES_URL || '').split(/[,;\n\r]+/).filter(Boolean).length || 1);
        const maxProxyTrials = Math.min(5, Math.max(1, cookieProxyList.length));

        for (let cycle = 0; cycle < Math.max(1, maxCycles); cycle++) {
          try {
            // Rotate/download cookies (downloadCookies handles rotation index)
            await downloadCookies();
          } catch (e) {
            console.warn('[YtDlp] Cookie rotation/download failed:', e?.message || e);
          }

          // Try with a set of proxies (including no-proxy)
          const triedProxies = new Set();
          for (let p = 0; p < maxProxyTrials + 1; p++) {
            const proxy = p === 0 ? null : pickProxy();
            if (proxy) {
              if (triedProxies.has(proxy)) continue;
              triedProxies.add(proxy);
              console.log(`[YtDlp] Trying proxy: ${proxy}`);
            } else {
              console.log('[YtDlp] Trying without proxy');
            }

            try {
              const out = await execFilePromise(getYtDlpCommandCandidates()[0] || 'yt-dlp', args, {
                env: {
                  ...process.env,
                  PYTHONWARNINGS: 'ignore',
                  YTDL_NO_UPDATE: '1',
                  YT_DLP_NO_UPDATE: '1',
                  ...(proxy ? { YT_DLP_PROXY: proxy } : {})
                }
              });
              const parsed = parseFirstJsonObject(typeof out === 'string' ? out : String(out || ''));
              if (!parsed) throw new Error('yt-dlp devolvió salida sin JSON válido (proxy trial)');
              console.log('[YtDlp] Success after cookie/proxy rotation');
              return parsed;
            } catch (innerErr) {
              lastErr = innerErr;
              const innerMsg = innerErr && (innerErr.message || String(innerErr));
              console.warn('[YtDlp] Retry with proxy failed:', innerMsg?.substring(0, 200));
              // small backoff
              await sleep(1000 * Math.pow(2, p));
              // if still auth block, continue to next proxy
              continue;
            }
          }
          // exponential backoff between cycles
          await sleep(Math.min(30000, 1000 * Math.pow(2, cycle)));
        }
      }
    }
  }

  // As a last effort, try the ytdlp-exec JS wrapper with same rotation strategy
  try {
    const proxy = pickProxy();
    const opts = {
      dumpSingleJson: true,
      ...(proxy ? { proxy } : {}),
      // leave other options to callers
    };
    const out = await ytdlp(args[args.length - 1] || '', opts).catch(e => { throw e; });
    const parsed = typeof out === 'string' ? parseFirstJsonObject(out) : out;
    if (parsed) return parsed;
  } catch (e) {
    lastErr = lastErr || e;
  }

  throw lastErr || new Error('No se pudo ejecutar yt-dlp en este entorno');
}

async function runYtDlpVersion() {
  let lastErr;
  for (const cmd of getYtDlpCommandCandidates()) {
    try {
      const out = await execFilePromise(cmd, ["--version"]);
      return String(out || "").trim();
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("No se pudo ejecutar yt-dlp --version");
}

function pickMostViewedEntry(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const valid = entries.filter((e) => e && e.id);
  if (!valid.length) return null;
  valid.sort((a, b) => {
    const va = Number(a.view_count || a.viewCount || 0);
    const vb = Number(b.view_count || b.viewCount || 0);
    return vb - va;
  });
  return valid[0];
}

function sanitizeYouTubeUrl(url) {
  try {
    const u = new URL(url);
    if (u.hostname.includes("youtube.com") || u.hostname === "youtu.be") {
      let videoId = u.hostname === "youtu.be" ? u.pathname.slice(1) : u.searchParams.get("v");
      if (!videoId) return url;
      const timeParam = u.searchParams.get("t");
      return `https://www.youtube.com/watch?v=${videoId}` + (timeParam ? `&t=${timeParam}` : "");
    }
  } catch {}
  return url;
}

function normalizePlaylistUrl(url) {
  try {
    const u = new URL(String(url || ""));
    if (u.hostname === "music.youtube.com") u.hostname = "www.youtube.com";
    if (u.pathname === "/playlist") {
      const list = u.searchParams.get("list");
      if (list) {
        u.search = "";
        u.searchParams.set("list", list);
      }
    }
    return u.toString();
  } catch {
    return url;
  }
}

async function getPlaylistItems(url) {
  // Priorizar binario yt-dlp del sistema (estable en contenedores) con fallback a yt-dlp-exec.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const normalized = String(url || "").replace("music.youtube.com", "www.youtube.com");
      
      // Determinar ruta de cookies (con fallback)
      const basePath = "/app/cookies/youtube.txt";
      let cookiesPath = getActiveCookiesPath();
      if (!cookiesPath && fs.existsSync(basePath)) {
        const isValid = validateCookiesFile(basePath, false);
        if (isValid) cookiesPath = basePath;
      }
      
      const currentUA = process.env.YT_DLP_USER_AGENT || pickUserAgent();
      const playerClients = YOUTUBE_PLAYER_CLIENTS;
      const proxy = pickProxy();
      if (proxy) console.log(`[YtDlp] Using proxy for playlist: ${proxy}`);
      
      const args = [
        "-J",
        "--flat-playlist",
        "--no-warnings",
        "--quiet",
        "--user-agent", currentUA,
        "--extractor-args", playerClients,
        "--geo-bypass",
        "--force-ipv4",
        "--socket-timeout", "50",
        "--read-timeout", "30",
        "--retries", "5",
        "--retry-sleep", "2",
        "--fragment-retries", "5",
        "--skip-unavailable-fragments",
        "--referer", "https://www.youtube.com/",
        "--http-chunk-size", "10485760",
        normalized
      ];
      if (proxy) {
        args.splice(args.length - 1, 0, "--proxy", proxy);
      }
      if (cookiesPath) args.splice(4, 0, "--cookies", cookiesPath);

      let parsed;
      try {
        parsed = await runYtDlpJson(args);
      } catch (cmdErr) {
        const proxy = pickProxy();
        if (proxy) console.log(`[YtDlp] Using proxy for playlist (ytdlp): ${proxy}`);
        const ytdlpOpts = {
      dumpSingleJson: true,
      flatPlaylist: true,
      noWarnings: true,
      quiet: true,
      userAgent: currentUA,
      ...(cookiesPath ? { cookies: cookiesPath } : {}),
      extractorArgs: playerClients,
      geoBypass: true,
      socketTimeout: 50,
      retries: 5,
      fragmentRetries: 5,
      referer: "https://www.youtube.com/"
        };
        if (proxy) ytdlpOpts.proxy = proxy;
        const out = await ytdlp(normalized, ytdlpOpts);
        parsed = typeof out === "string" ? parseFirstJsonObject(out) : out;
        if (!parsed) throw cmdErr;
      }

      if (parsed && Array.isArray(parsed.entries)) return parsed.entries.filter(Boolean).map(e => ({ id: e.id, title: e.title }));
      if (parsed && parsed.id) return [{ id: parsed.id, title: parsed.title }];
      return [];
    } catch (err) {
      const msg = err && (err.message || String(err));
      console.error(`Intento ${attempt + 1}: Error en getPlaylistItems:`, msg?.substring(0, 200));
      if (msg && /EBUSY|resource busy|locked/i.test(msg)) { await sleep(YT_DLP_BACKOFF_MS + attempt * 300); continue; }
      if (isYouTubeAuthBlock(msg)) {
        const refreshed = await refreshCookiesIfNeeded("playlist auth block");
        if (refreshed) {
          await sleep(humanDelay(YT_DLP_BACKOFF_MS));
          continue;
        }
        throw new Error("❌ DETECCIÓN DE BOT: YouTube bloqueó la solicitud. Se requieren cookies NUEVAS o cambio de IP/región.");
      }
      if (attempt === 2) throw new Error("No se pudo ejecutar yt-dlp después de varios intentos.");
    }
  }
}

async function ensureUrlResolutionThrottle() {
  // Forzar un delay mínimo entre resoluciones de URLs para evitar rate limiting de YouTube
  const now = Date.now();
  const elapsed = now - lastUrlResolutionTime;
  const minDelay = humanDelay(YT_DLP_BACKOFF_MS); // Con variabilidad aleatoria
  
  if (elapsed < minDelay) {
    const waitTime = minDelay - elapsed;
    console.log(`⏳ Throttle URL: esperando ${waitTime}ms para evitar rate limit`);
    await sleep(waitTime);
  }
  
  lastUrlResolutionTime = Date.now();
}

async function ensureVoiceConnection(channel, textChannel) {
  const guildId = channel?.guild?.id;
  if (!guildId) return;

  const currentVoice = distube.voices?.get?.(guildId);
  if (currentVoice?.channelId === channel.id) return;

  try {
    if (currentVoice && currentVoice.channelId !== channel.id) {
      try { distube.voices.leave(guildId); } catch {}
    }

    if (typeof distube.voices?.join === "function") {
      await distube.voices.join(channel);
      await sleep(300);
      if (textChannel) await safeSend(textChannel, "🔊 Conectando al canal de voz...");
    }
  } catch (err) {
    console.error("Error asegurando conexión de voz:", err?.message || err);
    throw err;
  }
}

async function tryPlayWithRetries(videoUrl, channel, member, textChannel, maxAttempts = MAX_PLAY_RETRIES) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      if (isGuildInterrupted(channel.guild.id)) return { ok: false, err: "Interrupción global activada" };
      await ensureVoiceConnection(channel, textChannel);
      await distube.play(channel, videoUrl, { textChannel, member, skip: false });
      return { ok: true };
    } catch (err) {
      const msg = err && (err.message || String(err));
      if (isGuildInterrupted(channel.guild.id)) return { ok: false, err: "Interrupción global activada" };

      // Solo reintentar en errores transitorios reales.
      const isTransient = !!msg && (
        /EBUSY|resource busy|locked/i.test(msg) ||
        /ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENETUNREACH/i.test(msg) ||
        /HTTP Error 429|Too Many Requests/i.test(msg) ||
        /temporar|timed out|timeout/i.test(msg)
      );

      if (isTransient) {
        console.warn(`⚠️ Reintentando play (${attempt + 1}/${maxAttempts}) por error transitorio: ${String(msg).substring(0, 180)}`);
        await sleep(humanDelay(YT_DLP_BACKOFF_MS + attempt * 500));
        continue;
      }
      if (isYouTubeAuthBlock(msg)) {
        const refreshed = await refreshCookiesIfNeeded("play auth block");
        if (refreshed && attempt < maxAttempts - 1) {
          await sleep(humanDelay(YT_DLP_BACKOFF_MS));
          continue;
        }
        return { ok: false, err: "Error de autenticación de YouTube. Se requieren cookies nuevas o un cambio de IP/región." };
      }
      return { ok: false, err: msg || "Error desconocido" };
    }
  }
  return { ok: false, err: "Máximo de reintentos alcanzado (yt-dlp ocupado)" };
}

// ===== Configuración principal =====
const TOKEN = process.env.TOKEN || process.env.DISCORD_TOKEN;

const listaPruebas = ["https://youtu.be/H62lqxqc-I0?si=o9CdtroNggnsLjcD"];

const safeSend = async (ch, content) => {
  try {
    if (ch?.send) {
      if (typeof content === "string" && content.length > 2000) content = content.substring(0, 1997) + "...";
      await ch.send(content);
    }
  } catch (e) {
    console.error("safeSend error:", e);
  }
};

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

// Auto-disconnect: Map para almacenar timers de desconexión por guild
const autoDisconnectTimers = new Map();
const AUTO_DISCONNECT_DELAY = 1 * 60 * 1000; // 1 minuto en milisegundos

// Si el entrypoint ya descargó/filtró cookies en /app/cookies/youtube.txt, expónlas
// a yt-dlp antes de instanciar el plugin para que éste pase --cookies automáticamente.
// DEBE ejecutarse de forma async para permitir await de downloadCookies
await (async () => {
  try {
    // Intentar descargar cookies desde YT_DLP_COOKIES_URL PRIMERO (esta es la autoridad)
    if (process.env.YT_DLP_COOKIES_URL) {
      console.log("🍪 Descargando cookies desde URL (YT_DLP_COOKIES_URL)...");
      try {
        await downloadCookies();
      } catch (e) {
        console.error("❌ Fallo al descargar cookies:", e?.message || e);
      }
    }
    
    // Validar y cachear lo que tengamos
    if (process.env.YT_DLP_COOKIES) {
      const isValid = validateCookiesFile(process.env.YT_DLP_COOKIES, true);
      if (!isValid) {
        console.error("❌ Cookies configuradas pero NO son válidas. Limpiando...");
        delete process.env.YT_DLP_COOKIES;
        cookiesValidationCache = { path: null, isValid: false, checked: true };
      }
    }
  } catch (e) {
    console.error("Error al configurar cookies:", e?.message || e);
  }
})();

// Verificar una última vez que tenemos cookies antes de instanciar el plugin
const cookiesPath = getActiveCookiesPath();
if (!cookiesPath) {
  console.warn("⚠️  ADVERTENCIA: No se encontraron cookies válidas. yt-dlp puede fallar con algunos videos.");
} else {
  console.log(`✅ Cookies activas configuradas: ${cookiesPath}`);
}

// Función para obtener args de yt-dlp con cookies (se llamará dinámicamente)
function getYtDlpArgsWithCookies() {
  const basePath = "/app/cookies/youtube.txt";
  let cookieArg = [];
  
  // Intentar usar cookies descargadas primero
  const activeCookies = getActiveCookiesPath();
  if (activeCookies) {
    console.log(`[YtDlp] Usando cookies de: ${activeCookies}`);
    cookieArg = ['--cookies', activeCookies];
  } else if (fs.existsSync(basePath)) {
    // Fallback a cookies estáticas en /app/cookies/youtube.txt
    const isValid = validateCookiesFile(basePath, false);
    if (isValid) {
      console.log(`[YtDlp] Usando cookies estáticas de: ${basePath}`);
      cookieArg = ['--cookies', basePath];
    }
  }

  // User-Agent dinámico (puede ser fijado por env)
  const currentUA = process.env.YT_DLP_USER_AGENT || pickUserAgent();
  const playerClients = YOUTUBE_PLAYER_CLIENTS;
  const proxy = pickProxy();
  if (proxy) console.log(`[YtDlp] Using proxy: ${proxy}`);
  const proxyArg = proxy ? ['--proxy', proxy] : [];
  
  return [
    '--format', 'bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best',
    '--user-agent', currentUA,
    '--impersonate', YT_DLP_IMPERSONATE,
    '--extractor-args', playerClients,
    '--geo-bypass',
    '--force-ipv4',
    '--no-cache-dir',
    '--referer', 'https://www.youtube.com/',
    '--socket-timeout', '40',
    '--retries', '3',
    '--fragment-retries', '3',
    '--no-check-certificates',
    '--no-warnings',
    ...cookieArg,
    ...proxyArg
  ];
}

// Importar el plugin dinámicamente DESPUÉS de configurar env vars para evitar que se impriman warnings
const { YtDlpPlugin } = await import("@distube/yt-dlp");

const distube = new DisTube(client, {
  plugins: [new YtDlpPlugin({ 
    update: false,
    ytdlpArgs: getYtDlpArgsWithCookies()
  })],
  ffmpeg: DEFAULT_FFMPEG,
  nsfw: false,
  emitNewSongOnly: true,
  savePreviousSongs: true
});

// Map para rastrear retries de canciones por guild
const songRetries = new Map();

// Throttle para resoluciones de URLs (evita rate limiting de YouTube)
let lastUrlResolutionTime = 0;

// Renovar cookies cada 30 minutos
setInterval(async () => {
  const cookiesUrl = process.env.YT_DLP_COOKIES_URL;
  if (cookiesUrl) {
    try {
      console.log("🔄 Renovando cookies de YouTube...");
      await downloadCookies();
      getActiveCookiesPath();
      console.log("✅ Cookies renovadas exitosamente");
      
      // Verificar que las cookies se descargaron correctamente
      const cookiesPath = getActiveCookiesPath() || '/app/cookies/youtube.txt';
      if (fs.existsSync(cookiesPath)) {
        const stats = fs.statSync(cookiesPath);
        console.log(`📊 Cookies file size: ${stats.size} bytes, modified: ${stats.mtime}`);
      } else {
        console.error("⚠️ Cookies file not found after download!");
      }
    } catch (error) {
      console.error("❌ Error renovando cookies:", error.message);
    }
  }
}, 30 * 60 * 1000); // 30 minutos

// ================== Eventos DisTube ==================
distube
  .on("initQueue", (queue) => { queue.autoplay = true; safeSend(queue.textChannel, "🧱 Cola inicializada (autoplay: ON)."); })
  .on("debug", (message, queue) => {
    const gid = queue?.id || queue?.textChannel?.guild?.id || "unknown";
    console.log(`[DisTube:debug][${gid}]`, message);
  })
  .on("addList", (queue, playlist) => {
    safeSend(queue.textChannel, `📃 Playlist detectada: **${playlist.name}** \n• Total: ${playlist.songs.length} canciones.`);
    if (playlist.songs.length > 5) {
      const preview = playlist.songs.slice(0, 5).map((s, i) => `${i + 1}. ${s.name || "Desconocida"}`).join("\n");
      safeSend(queue.textChannel, "🔎 Primeras 5 canciones:\n```\n" + preview + "\n```");
    }
    
    // Pausa durante 2 segundos para permitir que yt-dlp termine de expandir la playlist
    // y FFmpeg se inicialice correctamente
    if (queue.playing && playlist.songs.length > 1) {
      queue.pause();
      safeSend(queue.textChannel, "⏸️ Esperando a que se cargue la playlist...");
      setTimeout(() => {
        try { queue.resume(); }
        catch (e) { console.error("Error al reanudar después de delay de playlist:", e); }
      }, 2000);
    }
  })
  .on("addSong", (queue, song) => safeSend(queue.textChannel, `➕ Añadido: \`${song.name || "Desconocida"}\``))
  .on("playSong", (queue, song) => {
    // Calcular la posición correcta basada en previousSongs
    const totalPlayed = queue.previousSongs?.length || 0;
    const totalSongs = totalPlayed + queue.songs.length;
    const currentPos = totalPlayed + 1;
    safeSend(queue.textChannel, `▶️ Reproduciendo (${currentPos}/${totalSongs}): \`${song.name || "Desconocida"}\``);
    
    // Limpiar retries de canciones anteriores cuando una se reproduce exitosamente
    const guildId = queue.id || queue.voiceChannel?.guild?.id;
    if (guildId && song?.id) {
      const retryKey = `${guildId}-${song.id}`;
      songRetries.delete(retryKey);
    }
  })
  .on("finish", (queue) => safeSend(queue.textChannel, "✅ Reproducción terminada."))
  .on("empty", (queue) => safeSend(queue.textChannel, "👋 Canal de voz vacío. Me desconecto."))
  .on("error", async (error, queue) => {
    // Firma correcta en DisTube v5: (error, queue)
    try {
      console.error("Error de DisTube:", error);
      let msg = "Error desconocido";
      if (error?.message) msg = error.message;
      else if (typeof error === "string") msg = error;
      else {
        try { msg = JSON.stringify(error, (k, v) => (["distube", "voice", "client", "queue"].includes(k) ? "[Circular]" : v)); }
        catch { msg = String(error); }
      }
      
      // Manejar error de parse JSON de yt-dlp
      if (msg.includes("Unexpected token") && msg.includes("is not valid JSON")) {
        console.error("[yt-dlp JSON parse error] Probablemente rate limit o cookies expiradas");
        msg = "Error de yt-dlp: posible rate limit o problema de autenticación. Reintenta en unos segundos.";
      }

      if (isYouTubeAuthBlock(msg)) {
        await refreshCookiesIfNeeded("DisTube error handler");
        msg = "Error de autenticación de YouTube. Se renovaron cookies y se puede reintentar.";
      }
      
      // Manejar error yt-dlp mejorado del patch
      if (error?.ytdlpError && error?.originalOutput) {
        console.error("[yt-dlp error capturado]", error.originalOutput);
        msg = "Error de yt-dlp: " + (error.message || "problema de extracción");
      }
      
      // Si es error de FFmpeg, intentar retry
      if (/FFMPEG_EXITED|ffmpeg exited/i.test(msg) && queue) {
        const guildId = queue.id || queue.voiceChannel?.guild?.id;
        const currentSong = queue.songs[0];
        
        if (guildId && currentSong && queue.songs.length > 0) {
          const retryKey = `${guildId}-${currentSong.id}`;
          const retries = songRetries.get(retryKey) || 0;
          
          if (retries < 1) {
            // Primer error: retry
            songRetries.set(retryKey, retries + 1);
            console.log(`[Retry] Reintentando canción ${currentSong.name} (intento ${retries + 1}/1)`);
            safeSend(queue.textChannel, `🔄 Reintentando: \`${currentSong.name}\`...`);
            
            // Esperar un poco antes de reintentar
            await sleep(RETRY_DELAY_MS);
            
            try {
              // Verificar que aún hay cola y canción antes de skip
              if (queue.songs.length > 0 && queue.playing) {
                queue.skip();
              } else {
                console.log("[Retry] Cola vacía o no reproduciendo, no se puede retry");
              }
              return; // No mostrar error aún
            } catch (skipErr) {
              console.error("[Retry] Error en skip:", skipErr.message);
              return;
            }
          } else {
            // Segundo error: skip
            songRetries.delete(retryKey);
            console.log(`[Retry] Saltando canción ${currentSong.name} después de ${retries + 1} intentos`);
            safeSend(queue.textChannel, `⏭️ Saltando \`${currentSong.name}\` después de 2 intentos fallidos`);
            
            try {
              // Verificar que aún hay más canciones antes de skip
              if (queue.songs.length > 1) {
                queue.skip();
              } else {
                console.log("[Retry] No hay más canciones en la cola, deteniendo...");
                queue.stop();
              }
            } catch (skipErr) {
              console.error("[Retry] Error en skip final:", skipErr.message);
            }
            return; // No mostrar error
          }
        }
      }
      
      if (msg.includes("Sign in to confirm you're not a bot")) msg = "Error de autenticación de YouTube. Se requieren cookies. Contacta al administrador.";
      const target = queue?.textChannel;
      if (target) safeSend(target, `❌ **ERROR**: ${msg.substring(0, 1000)}`);
    } catch (e) {
      console.error("Error en manejador de 'error' de DisTube:", e);
    }
  });

// ================== Auto-disconnect cuando el bot está solo ==================
client.on("voiceStateUpdate", (oldState, newState) => {
  const botId = client.user.id;
  const guild = newState.guild || oldState.guild;
  
  // Encontrar el canal donde está el bot
  const botVoiceChannel = guild.members.cache.get(botId)?.voice?.channel;
  
  if (!botVoiceChannel) {
    // Bot no está en ningún canal, cancelar timer si existe
    if (autoDisconnectTimers.has(guild.id)) {
      clearTimeout(autoDisconnectTimers.get(guild.id));
      autoDisconnectTimers.delete(guild.id);
    }
    return;
  }
  
  // Contar usuarios reales (sin bots) en el canal
  const realUsers = botVoiceChannel.members.filter(member => !member.user.bot);
  
  if (realUsers.size === 0) {
    // Solo el bot está en el canal, iniciar timer si no existe
    if (!autoDisconnectTimers.has(guild.id)) {
      console.log(`[Auto-disconnect] Bot solo en canal de ${guild.name}. Timer de ${AUTO_DISCONNECT_DELAY / 1000 / 60} min iniciado.`);
      
      const timer = setTimeout(async () => {
        try {
          console.log(`[Auto-disconnect] Ejecutando auto-disconnect en ${guild.name}`);
          
          // Usar la misma lógica que !interrupt
          globalInterrupt.enabled = true;
          globalInterrupt.guildId = guild.id;
          
          const queue = distube.getQueue(guild.id);
          if (queue) {
            queue.stop();
            try { distube.voices.leave(guild.id); } catch (e) { console.error("Error al salir del canal de voz:", e); }
            await safeSend(queue.textChannel, "👋 Me desconecto del canal de voz por inactividad (sin usuarios por 1 minuto).");
          } else {
            try { distube.voices.leave(guild.id); } catch (e) { console.error("Error forzando desconexión:", e); }
          }
          
          setTimeout(() => { if (globalInterrupt.guildId === guild.id) { globalInterrupt.enabled = false; globalInterrupt.guildId = null; } }, 5000);
        } catch (error) {
          console.error("[Auto-disconnect] Error al desconectar:", error);
        } finally {
          autoDisconnectTimers.delete(guild.id);
        }
      }, AUTO_DISCONNECT_DELAY);
      
      autoDisconnectTimers.set(guild.id, timer);
    }
  } else {
    // Hay usuarios reales en el canal, cancelar timer
    if (autoDisconnectTimers.has(guild.id)) {
      console.log(`[Auto-disconnect] Usuario detectado en ${guild.name}. Timer cancelado.`);
      clearTimeout(autoDisconnectTimers.get(guild.id));
      autoDisconnectTimers.delete(guild.id);
    }
  }
});

// ================== Comandos (messageCreate) ==================
client.on("messageCreate", async (message) => {
  if (message.author.bot) return;
  const args = message.content.split(" ").filter(Boolean);
  const cmd = args.shift()?.toLowerCase();

  if (cmd === "!help") {
    const embed = new EmbedBuilder()
      .setColor("#0099ff")
      .setTitle("🎵 Comandos del Bot de Música")
      .setDescription("Lista de todos los comandos disponibles:")
      .addFields(
        { name: "🎶 !play [url/búsqueda]", value: "Reproduce un enlace o hace una búsqueda en YT" },
        { name: "📃 !playlist [url]", value: "Carga una playlist de YouTube/YouTube Music en la cola" },
        { name: "⏭️ !skip", value: "Salta la canción actual" },
        { name: "🛑 !interrupt", value: "Detiene la reproducción y limpia la cola" },
        { name: "📋 !queue", value: "Muestra la cola de reproducción actual" },
        { name: "🗑️ !remove [índice]", value: "Elimina una canción de la cola por su índice" },
        { name: "⏸️ !pause", value: "Pausa la reproducción" },
        { name: "▶️ !resume", value: "Reanuda la reproducción" },
        { name: "🔊 !volume [1-100]", value: "Ajusta el volumen (1-100)" },
        { name: "🔀 !shuffle", value: "Mezcla la cola" },
        { name: "🔁 !loop [off/song/queue]", value: "Modo loop" },
        { name: "🎤 !np", value: "Muestra la canción actualmente reproduciéndose" },
        { name: "⛔ !interrupt", value: "Interrumpe y reinicia internamente" },
        { name: "❓ !help", value: "Muestra esta ayuda" }
      )
      .setTimestamp();
    message.channel.send({ embeds: [embed] });
    return;
  }

  if (cmd === "!np") {
    const queue = distube.getQueue(message.guildId);
    if (!queue) return message.reply("❌ No hay canciones reproduciéndose.");
    const song = queue.songs[0];
    const embed = new EmbedBuilder()
      .setColor("#0099ff")
      .setTitle("🎵 Reproduciendo ahora")
      .setDescription(`**${song.name}**`)
      .addFields(
        { name: "Duración", value: song.formattedDuration, inline: true },
        { name: "Solicitado por", value: song.user?.toString() || "Desconocido", inline: true },
        { name: "URL", value: song.url || "No disponible" }
      )
      .setThumbnail(song.thumbnail || "https://i.imgur.com/AfFp7pu.png");
    message.channel.send({ embeds: [embed] });
    return;
  }

  if (cmd === "!diag") {
    const checks = [];
    try {
      const out = await execFilePromise(DEFAULT_FFMPEG, ["-version"]);
      const first = String(out || "").split("\n")[0];
      checks.push(`ffmpeg: ${first}`);
    } catch (e) { checks.push(`ffmpeg: ERROR (${e?.message || e})`); }
    try {
      const v = await runYtDlpVersion();
      checks.push(`yt-dlp: ${v}`);
    } catch (e) { checks.push(`yt-dlp: ERROR (${e?.message || e})`); }
    checks.push(`FFMPEG_PATH: ${DEFAULT_FFMPEG}`);
    checks.push(`PYTHONWARNINGS: ${process.env.PYTHONWARNINGS}`);
    checks.push(`YTDLP_DISABLE_DOWNLOAD: ${process.env.YTDLP_DISABLE_DOWNLOAD}`);
    await safeSend(message.channel, "Diagnóstico:\n" + checks.join("\n"));
    return;
  }

  if (cmd === "!shuffle") {
    const queue = distube.getQueue(message.guildId);
    if (!queue) return message.reply("❌ No hay canciones en la cola.");
    try { queue.shuffle(); message.channel.send("🔀 Cola mezclada aleatoriamente."); }
    catch (error) { message.reply(`❌ Error: ${error.message}`); }
    return;
  }

  if (cmd === "!loop") {
    const queue = distube.getQueue(message.guildId);
    if (!queue) return message.reply("❌ No hay canciones reproduciéndose.");
    const mode = args[0]?.toLowerCase();
    let modeText = "";
    if (!mode || mode === "off") { queue.setRepeatMode(0); modeText = "Loop desactivado"; }
    else if (mode === "song" || mode === "track") { queue.setRepeatMode(1); modeText = "Loop de canción activado"; }
    else if (mode === "queue" || mode === "list") { queue.setRepeatMode(2); modeText = "Loop de cola activado"; }
    else return message.reply("❌ Modo de loop no válido. Usa: off, song o queue");
    message.channel.send(`🔁 ${modeText}`);
    return;
  }

  if (cmd === "!play") {
    clearGuildInterrupt(message.guildId);
    const channel = message.member?.voice.channel;
    if (!channel) return message.reply("⚠️ Debes estar en un canal de voz.");
    const me = message.guild?.members?.me;
    const perms = channel.permissionsFor(me ?? client.user.id);
    if (!perms?.has(PermissionFlagsBits.Connect)) return message.reply("❌ No tengo permiso **Conectar**.");
    if (!perms?.has(PermissionFlagsBits.Speak)) return message.reply("❌ No tengo permiso **Hablar**.");

    let query = args.join(" ");
    if (!query) return message.reply("⚠️ Debes escribir el nombre de la canción o artista.");

    try {
      let isUrl = false; try { new URL(query); isUrl = true; } catch {}

      if (isUrl) {
        query = sanitizeYouTubeUrl(query);
        const res = await tryPlayWithRetries(query, channel, message.member, message.channel, MAX_PLAY_RETRIES);
        if (!res.ok) return safeSend(message.channel, `❌ Error al reproducir: ${res.err}`);
      } else {
        await safeSend(message.channel, `🔍 Buscando en YouTube: \`${query}\``);
        try {
          const searchArgs = [
            "-J",
            "--flat-playlist",
            "--ignore-errors",
            "--no-warnings",
            "--quiet",
            "--impersonate", YT_DLP_IMPERSONATE,
            "--extractor-args", YOUTUBE_PLAYER_CLIENTS,
            `ytsearch10:${query}`
          ];
          const cookiesPath = getActiveCookiesPath();
          const ua = process.env.YT_DLP_USER_AGENT || pickUserAgent();
          if (cookiesPath) searchArgs.splice(4, 0, "--cookies", cookiesPath);
          searchArgs.splice(4, 0, "--user-agent", ua);
          const proxy = process.env.YT_DLP_PROXY;
          if (proxy) searchArgs.splice(4, 0, "--proxy", proxy);

          let parsed;
          try {
            parsed = await runYtDlpJson(searchArgs);
          } catch {
            const ytdlpOpts = {
              dumpSingleJson: true,
              flatPlaylist: true,
              ignoreErrors: true,
              noWarnings: true,
              quiet: true,
              extractorArgs: YOUTUBE_PLAYER_CLIENTS,
              ...(cookiesPath ? { cookies: cookiesPath } : {}),
              ...(ua ? { userAgent: ua } : {})
            };
            if (proxy) ytdlpOpts.proxy = proxy;
            const out = await ytdlp(`ytsearch10:${query}`, ytdlpOpts);
            parsed = typeof out === "string" ? parseFirstJsonObject(out) : out;
          }
          if (!parsed) throw new Error("yt-dlp devolvió salida inválida en búsqueda");
          
          // Selecciona el resultado con mayor cantidad de vistas.
          let videoId = null;
          if (Array.isArray(parsed?.entries)) {
            const onlyValid = parsed.entries.filter((e) => e && e.id);
            const best = pickMostViewedEntry(onlyValid);
            if (best?.id) videoId = best.id;
          } else if (parsed?.id) {
            videoId = parsed.id;
          }

          // Fallback robusto: si ytsearch10 devolvió entradas nulas, probar una búsqueda plana de 1 resultado.
          if (!videoId) {
            const fallbackArgs = [
              "-J",
              "--flat-playlist",
              "--ignore-errors",
              "--no-warnings",
              "--quiet",
              "--impersonate", YT_DLP_IMPERSONATE,
              "--extractor-args", YOUTUBE_PLAYER_CLIENTS,
              `ytsearch1:${query}`
            ];
            const ua2 = process.env.YT_DLP_USER_AGENT || pickUserAgent();
            const proxy2 = process.env.YT_DLP_PROXY;
            if (cookiesPath) fallbackArgs.splice(5, 0, "--cookies", cookiesPath);
            fallbackArgs.splice(5, 0, "--user-agent", ua2);
            if (proxy2) fallbackArgs.splice(5, 0, "--proxy", proxy2);

            try {
              const fallbackParsed = await runYtDlpJson(fallbackArgs);
              if (Array.isArray(fallbackParsed?.entries)) {
                const first = fallbackParsed.entries.find((e) => e && e.id);
                if (first?.id) videoId = first.id;
              } else if (fallbackParsed?.id) {
                videoId = fallbackParsed.id;
              }
            } catch (fallbackErr) {
              console.error("Fallback de búsqueda falló:", fallbackErr?.message || fallbackErr);
            }
          }
          
          // Validate that we got a proper video ID (11 characters for YouTube)
          if (!videoId || videoId.length !== 11) {
            return safeSend(message.channel, `❌ No se encontraron resultados válidos para: \`${query}\``);
          }
          
          const url = `https://www.youtube.com/watch?v=${videoId}`;
          const res = await tryPlayWithRetries(url, channel, message.member, message.channel, MAX_PLAY_RETRIES);
          if (!res.ok) return safeSend(message.channel, `❌ Error al reproducir: ${res.err}`);
        } catch (err) {
          console.error("Error yt-dlp (búsqueda):", err);
          if (err.message && err.message.includes("Sign in to confirm you're not a bot")) return safeSend(message.channel, "❌ Error de autenticación de YouTube. Se requieren cookies. Contacta al administrador.");
          return safeSend(message.channel, `❌ Error en la búsqueda: ${err.message || err}`);
        }
      }
    } catch (error) {
      console.error("Error en !play:", error);
      if (error.message && error.message.includes("Sign in to confirm you're not a bot")) return safeSend(message.channel, "❌ Error de autenticación de YouTube. Se requieren cookies. Contacta al administrador.");
      await safeSend(message.channel, `❌ Error inesperado: ${error.message || error}`);
    }
    return;
  }

  if (cmd === "!skip") {
    const queue = distube.getQueue(message.guildId);
    if (!queue) return message.reply("❌ No hay canciones en la cola.");
    try { await queue.skip(); message.channel.send("⏭️ Canción saltada."); }
    catch (error) { message.reply(`❌ Error: ${error.message}`); }
    return;
  }

  if (cmd === "!stop") {
    const queue = distube.getQueue(message.guildId);
    if (!queue) return message.reply("❌ No hay canciones reproduciéndose.");
    try { await queue.stop(); message.channel.send("🛑 Reproducción detenida."); }
    catch (error) { message.reply(`❌ Error: ${error.message}`); }
    return;
  }

  if (cmd === "!queue") {
    const queue = distube.getQueue(message.guildId);
    if (!queue) return message.reply("❌ No hay canciones en la cola.");
    const songs = queue.songs.slice(0, 15).map((song, i) => `${i + 1}. ${song.name} - ${song.formattedDuration}`).join("\n");
    const totalDuration = queue.songs.reduce((acc, song) => acc + song.duration, 0);
    const hours = Math.floor(totalDuration / 3600);
    const minutes = Math.floor((totalDuration % 3600) / 60);
    let queueInfo = `🎵 **Cola de reproducción**\n• Total: ${queue.songs.length} canciones\n• Duración total: ${hours > 0 ? `${hours}h ` : ""}${minutes}m\n• Loop: ${queue.repeatMode === 0 ? "Off" : queue.repeatMode === 1 ? "Canción" : "Cola"}\n\n**Canciones:**\n${songs}`;
    if (queue.songs.length > 15) queueInfo += `\n\n...y ${queue.songs.length - 15} más`;
    safeSend(message.channel, queueInfo);
    return;
  }

  if (cmd === "!pause") {
    const queue = distube.getQueue(message.guildId);
    if (!queue) return message.reply("❌ No hay canciones reproduciéndose.");
    if (queue.paused) return message.reply("⏸️ La reproducción ya está pausada.");
    await queue.pause();
    message.channel.send("⏸️ Reproducción pausada.");
    return;
  }

  if (cmd === "!resume") {
    const queue = distube.getQueue(message.guildId);
    if (!queue) return message.reply("❌ No hay canciones reproduciéndose.");
    if (!queue.paused) return message.reply("▶️ La reproducción no está pausada.");
    await queue.resume();
    message.channel.send("▶️ Reproducción reanudada.");
    return;
  }

  if (cmd === "!volume") {
    const queue = distube.getQueue(message.guildId);
    if (!queue) return message.reply("❌ No hay canciones reproduciéndose.");
    const volume = parseInt(args[0]);
    if (isNaN(volume) || volume < 1 || volume > 100) return message.reply("⚠️ Por favor especifica un volumen entre 1 y 100.");
    await queue.setVolume(volume);
    message.channel.send(`🔊 Volumen ajustado a ${volume}%`);
    return;
  }

  if (cmd === "!remove") {
    const queue = distube.getQueue(message.guildId);
    if (!queue) return message.reply("❌ No hay canciones en la cola.");
    const index = parseInt(args[0]);
    if (isNaN(index) || index < 1 || index > queue.songs.length) return message.reply(`⚠️ Debes poner un número válido entre 1 y ${queue.songs.length}.`);
    const removed = queue.songs.splice(index - 1, 1)[0];
    message.channel.send(`🗑️ Eliminada: \`${removed.name}\``);
    return;
  }

  if (cmd === "!interrupt") {
    try {
      globalInterrupt.enabled = true;
      globalInterrupt.guildId = message.guildId;
      const queue = distube.getQueue(message.guildId);
      if (queue) {
        queue.stop();
        try { distube.voices.leave(message.guildId); } catch (e) { console.error("Error al salir del canal de voz:", e); }
      } else {
        try { distube.voices.leave(message.guildId); } catch (e) { console.error("Error forzando desconexión:", e); }
      }
      message.channel.send("⛔ **Interrupt ejecutado. Bot reiniciado.**");
    } catch (err) {
      console.error("Error en !interrupt:", err);
      message.channel.send(`❌ Error en interrupt: ${err.message}`);
    }
    return;
  }

  if (cmd === "!playlist") {
    clearGuildInterrupt(message.guildId);
    const channel = message.member?.voice.channel;
    if (!channel) return message.reply("⚠️ Debes estar en un canal de voz.");
    const url = normalizePlaylistUrl(args[0]);
    if (!url) return message.reply("⚠️ Debes pasar la URL de una playlist o álbum.");
    const me = message.guild?.members?.me;
    const perms = channel.permissionsFor(me ?? client.user.id);
    if (!perms?.has(PermissionFlagsBits.Connect)) return message.reply("❌ No tengo permiso **Conectar**.");
    if (!perms?.has(PermissionFlagsBits.Speak)) return message.reply("❌ No tengo permiso **Hablar**.");

    await safeSend(message.channel, `📃 Expandiendo playlist: \`${url}\``);

    let items;
    try { items = await getPlaylistItems(url); }
    catch (err) {
      console.error("Error obteniendo items de playlist:", err);
      if (err.message && err.message.includes("Error de autenticación")) return await safeSend(message.channel, "❌ Error de autenticación de YouTube. Se requieren cookies. Contacta al administrador.");
      return await safeSend(message.channel, `❌ No se pudo expandir la playlist: ${err?.message || err}`);
    }
    if (!items || items.length === 0) return await safeSend(message.channel, "❌ No se encontraron canciones en esa playlist.");

    let added = 0, skipped = 0, failed = [];
    for (let i = 0; i < items.length; i++) {
      if (isGuildInterrupted(message.guildId)) {
        await safeSend(message.channel, "⛔ **Playlist interrumpida. Se canceló el agregado restante.**");
        return;
      }
      const it = items[i];
      if (!it || !it.id) { skipped++; continue; }
      const videoUrl = `https://www.youtube.com/watch?v=${it.id}`;

      try {
        // Throttle para evitar rate limiting
        await ensureUrlResolutionThrottle();
        if (isGuildInterrupted(message.guildId)) {
          await safeSend(message.channel, "⛔ **Playlist interrumpida. Se canceló el agregado restante.**");
          return;
        }
        
        if (i === 0) {
          // PRIMERA CANCIÓN: reproducir para iniciar la cola
          const res = await tryPlayWithRetries(videoUrl, channel, message.member, message.channel, 1);
          if (!res.ok) {
            failed.push({ index: i + 1, id: it.id, error: res.err });
            await safeSend(message.channel, `❌ Error con canción #${i + 1}: ${res.err}`);
            skipped++;
            continue;
          }
          added++;
        } else {
          // CANCIONES POSTERIORES: usar el mismo flujo robusto de play/retry para encolar.
          const res = await tryPlayWithRetries(videoUrl, channel, message.member, message.channel, 1);
          if (!res.ok) {
            failed.push({ index: i + 1, id: it.id, error: res.err });
            await safeSend(message.channel, `❌ Error con canción #${i + 1}: ${res.err}`);
            skipped++;
            continue;
          }
          added++;
        }
      } catch (err) {
        failed.push({ index: i + 1, id: it.id, error: err?.message || String(err) });
        await safeSend(message.channel, `❌ Error con canción #${i + 1}: ${err?.message || err}`);
        skipped++;
      }
      
      // Delay reducido entre canciones
      if (i > 0) {
        await sleep(Math.random() * 500 + 300); // 300-800ms entre canciones
      } else {
        await sleep(humanDelay(ENQUEUE_DELAY_MS));
      }

      if (isGuildInterrupted(message.guildId)) {
        await safeSend(message.channel, "⛔ **Playlist interrumpida. Se canceló el agregado restante.**");
        return;
      }
    }

    let resumen = `✅ Playlist procesada. Añadidas: ${added}. Saltadas: ${skipped}.`;
    if (failed.length) {
      const short = failed.slice(0, 6).map(f => `#${f.index} id=${f.id}`).join(", ");
      resumen += ` Errores: ${failed.length} (ej: ${short}${failed.length > 6 ? ", ..." : ""})`;
    }
    await safeSend(message.channel, resumen);
    return;
  }
});

// Evento clientReady (antes era 'ready' pero se deprecó en Discord.js v15)
client.once("clientReady", () => {
  console.log(`✅ Bot conectado como ${client.user.tag}`);
  console.log(`✅ FFmpeg configurado correctamente (ruta: ${DEFAULT_FFMPEG})`);
  console.log(`✅ Lista de pruebas cargada con ${listaPruebas.length} canciones`);
  if (process.env.YT_DLP_COOKIES) console.log(`✅ Cookies de YouTube configuradas: ${process.env.YT_DLP_COOKIES}`);
  else console.warn("⚠️  No se encontraron cookies de YouTube. Algunos videos pueden requerir autenticación.");
  client.user.setActivity("!help para comandos", { type: "LISTENING" });
});

// Login con descarga de cookies
(async () => {
  try {
    // Login del bot (las cookies ya se descargaron antes de instanciar el plugin)
    await client.login(TOKEN);
  } catch (error) {
    console.error("Error al conectar el bot:", error);
    process.exit(1);
  }
})();