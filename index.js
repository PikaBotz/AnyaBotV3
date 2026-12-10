import cluster from "node:cluster";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import https from "node:https";
import os from "node:os";
import crypto from "node:crypto";
import { execSync } from "node:child_process";

/**
 * Absolute path to the directory of the current module.
 * @type {string}
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Target Python version for the standalone runtime.
 * @type {string}
 */
const PYTHON_VERSION = '3.10.14';

/**
 * Release date tag for the standalone Python build.
 * @type {string}
 */
const RELEASE_DATE = '20240726';

/**
 * Directory where the local Python runtime will be installed.
 * @type {string}
 */
const INSTALL_DIR = path.join(__dirname, 'python_runtime');

/**
 * Path to the Python requirements file.
 * @type {string}
 */
const REQUIREMENTS_FILE = fs.existsSync(path.join(__dirname, 'python', 'requirements.txt'))
  ? path.join(__dirname, 'python', 'requirements.txt')
  : path.join(__dirname, 'requirements.txt');

/**
 * Temporary directory path used for downloads and extraction.
 * @type {string}
 */
const TEMP_DIR = path.join(__dirname, 'data', 'temp');

/**
 * Minimum required major version of Python.
 * @type {number}
 */
const MINIMUM_PYTHON_MAJOR = 3;

/**
 * Minimum required minor version of Python.
 * @type {number}
 */
const MINIMUM_PYTHON_MINOR = 10; 

/**
 * Default Cloudflare R2 / CDN release manifest URL.
 * Override at runtime via the `RELEASE_MANIFEST_URL` environment variable.
 * @type {string}
 */
const DEFAULT_MANIFEST_URL = 'https://pub-2c2f7c46a4c74717832bc2cfc7db04b7.r2.dev/manifest.json';

/**
 * Tracks the running state of the bot cluster process.
 * @type {boolean}
 */
let isRunning = false;

/**
 * 48-hour automatic restart timer.
 * @type {NodeJS.Timeout|null}
 */
let restartTimer = null;
const crashTimestamps = [];
const parsedMaxRestarts = Number.parseInt(process.env.MAX_RESTARTS_PER_MIN ?? "", 10);
const MAX_RESTARTS_PER_MIN = Number.isFinite(parsedMaxRestarts) ? Math.max(1, Math.min(20, parsedMaxRestarts)) : 4;

/**
 * Ensures the temporary directory exists upon startup.
 */
/**
 * Standalone logger for index.js (must work with zero dependencies before
 * node_modules or core/console.js exist in a fresh self-bootstrapping container).
 */
function bootLog(level, msg, tag = "[BOOT]") {
  if (global.logIt?.[level]) {
    global.logIt[level](msg, { label: tag });
    return;
  }
  const ansi = { info: "\x1b[36m", success: "\x1b[32m", warn: "\x1b[33m", error: "\x1b[31m" };
  const color = ansi[level] || "\x1b[36m";
  const fn = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
  fn(`${color}${tag}\x1b[0m ${msg}`);
}

if (!fs.existsSync(TEMP_DIR)) {
  try { fs.mkdirSync(TEMP_DIR, { recursive: true }); }
  catch (e) { bootLog("error", `Failed to create temp dir: ${e.message}`); }
}

/**
 * Promisified timeout to pause execution for a specified duration.
 * @param {number} ms - Milliseconds to delay.
 * @returns {Promise<void>}
 */
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Array storing installation logs for error reporting.
 * @type {string[]}
 */
let setupLogHistory = [];

/**
 * Logs a message to the console and appends it to the setup history array.
 * @param {string} msg - The message to log.
 * @param {('info'|'warn'|'error'|'success')} [type='info'] - The log severity type.
 */
function setupLog(msg, type = 'info') {
    const timestamp = new Date().toISOString();
    const logStr = `[${timestamp}] [${type.toUpperCase()}] ${msg}`;

    if (setupLogHistory.length >= 200) setupLogHistory.shift();
    setupLogHistory.push(logStr);

    bootLog(type, msg, "[SETUP]");
}


function computeLocalDepsHash() {
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
        const depsObj = {
            dependencies: pkg.dependencies || {},
            optionalDependencies: pkg.optionalDependencies || {},
            overrides: pkg.overrides || {},
        };
        const reqPath = fs.existsSync(path.join(__dirname, 'python', 'requirements.txt'))
            ? path.join(__dirname, 'python', 'requirements.txt')
            : path.join(__dirname, 'requirements.txt');
        const reqRaw = fs.existsSync(reqPath)
            ? fs.readFileSync(reqPath, 'utf8').replace(/\r\n/g, '\n').trim()
            : '';
        return crypto
            .createHash('sha256')
            .update(JSON.stringify(depsObj) + '\n---\n' + reqRaw, 'utf8')
            .digest('hex')
            .slice(0, 24);
    } catch {
        return '';
    }
}

function sha256File(filePath) {
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(filePath));
    return hash.digest('hex');
}

function fetchJson(url, timeoutMs = 8000, redirects = 0) {
    return new Promise((resolve, reject) => {
        if (redirects > 6) return reject(new Error('Too many redirects'));
        const req = https.get(
            url,
            {
                headers: {
                    'User-Agent': 'AnyaBotV3-Bootstrapper/3.1',
                    'Cache-Control': 'no-cache',
                },
                timeout: timeoutMs,
            },
            (res) => {
                if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
                    const nextUrl = new URL(res.headers.location, url).toString();
                    res.resume();
                    return fetchJson(nextUrl, timeoutMs, redirects + 1).then(resolve, reject);
                }
                if (res.statusCode !== 200) {
                    res.resume();
                    return reject(new Error(`HTTP ${res.statusCode}`));
                }
                let body = '';
                res.on('data', (chunk) => (body += chunk));
                res.on('end', () => {
                    try {
                        resolve(JSON.parse(body));
                    } catch (e) {
                        reject(new Error(`Invalid JSON from manifest: ${e.message}`));
                    }
                });
            },
        );
        req.on('timeout', () => req.destroy(new Error('Manifest request timed out')));
        req.on('error', reject);
    });
}

function downloadDirectUrl(url, destPath, redirects = 0) {
    return new Promise((resolve, reject) => {
        if (redirects > 8) return reject(new Error('Too many redirects while downloading archive'));
        const req = https.get(
            url,
            {
                headers: { 'User-Agent': 'AnyaBotV3-Bootstrapper/3.1' },
                timeout: 60000,
            },
            (res) => {
                if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
                    const nextUrl = new URL(res.headers.location, url).toString();
                    res.resume();
                    return downloadDirectUrl(nextUrl, destPath, redirects + 1).then(resolve, reject);
                }
                if (res.statusCode !== 200) {
                    res.resume();
                    return reject(new Error(`Archive download failed with HTTP ${res.statusCode}`));
                }
                const out = fs.createWriteStream(destPath);
                res.pipe(out);
                out.on('finish', () => {
                    out.close();
                    resolve();
                });
                out.on('error', (err) => {
                    try { fs.unlinkSync(destPath); } catch {}
                    reject(err);
                });
            },
        );
        req.on('timeout', () => req.destroy(new Error('Archive download timed out')));
        req.on('error', reject);
    });
}

function getManifestUrl() {
    return readBootstrapEnv('RELEASE_MANIFEST_URL') || DEFAULT_MANIFEST_URL;
}

async function fetchReleaseManifest(timeoutMs = 8000, maxAttempts = 3) {
    const manifestUrl = getManifestUrl();
    if (!manifestUrl) return null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const data = await fetchJson(manifestUrl, timeoutMs);
            if (!data || !data.url) throw new Error('manifest.json missing release url');
            return data;
        } catch (err) {
            if (attempt >= maxAttempts) {
                setupLog(`Failed to fetch R2 release manifest after ${maxAttempts} attempt(s): ${err.message}`, 'warn');
                return null;
            }
            await delay(1500 * attempt);
        }
    }
    return null;
}

async function downloadReleaseArchive(zipPath, manifest = null) {
    const activeManifest = manifest || (await fetchReleaseManifest(10000, 3));
    if (!activeManifest?.url) {
        throw new Error(
            `Unable to fetch release manifest from ${getManifestUrl() || '(unset RELEASE_MANIFEST_URL)'}. ` +
            'Ensure your Cloudflare R2 manifest.json is published and publicly accessible.',
        );
    }

    const expectedSha = activeManifest.sha256 ? String(activeManifest.sha256).toLowerCase().trim() : null;
    const candidates = [
        activeManifest.url,
        ...(Array.isArray(activeManifest.mirrors) ? activeManifest.mirrors : []),
    ].filter(Boolean);

    let lastErr = null;
    for (const candidateUrl of candidates) {
        for (let attempt = 1; attempt <= 2; attempt++) {
            try {
                setupLog(`Downloading release archive (v${activeManifest.version || 'latest'}) from Cloudflare R2...`);
                await downloadDirectUrl(candidateUrl, zipPath);
                if (expectedSha) {
                    const actualSha = sha256File(zipPath).toLowerCase();
                    if (actualSha !== expectedSha) {
                        fs.rmSync(zipPath, { force: true });
                        throw new Error(`SHA-256 mismatch (expected ${expectedSha.slice(0, 12)}..., got ${actualSha.slice(0, 12)}...)`);
                    }
                    setupLog(`SHA-256 checksum verified (${actualSha.slice(0, 12)}...).`, 'success');
                }
                return { source: 'r2', manifest: activeManifest };
            } catch (err) {
                lastErr = err;
                setupLog(`Download attempt ${attempt} failed (${err.message})...`, 'warn');
                if (attempt < 2) await delay(2000);
            }
        }
    }

    throw new Error(`Release archive download failed across all R2/CDN URLs: ${lastErr?.message || 'unknown error'}`);
}

function isEphemeralContainer() {
    if (process.env.KOYEB_APP_NAME || process.env.KOYEB_SERVICE_NAME || process.env.KOYEB_SERVICE_ID) return true;
    if (process.env.RENDER || process.env.RENDER_SERVICE_ID) return true;
    if (process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID) return true;
    if (process.env.DYNO) return true;
    try {
        if (fs.existsSync('/.dockerenv') && !process.env.P_SERVER_UUID) return true;
    } catch {}
    return false;
}

async function checkEphemeralBootOverlay() {
    if (!isEphemeralContainer()) return;
    if (readBootstrapEnv('AUTO_OVERLAY_UPDATE').toLowerCase() !== 'true') return;
    const manifest = await fetchReleaseManifest(4500);
    if (!manifest || !manifest.version) return;

    let localVersion = '';
    try {
        localVersion = String(JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || '');
    } catch {}

    const remoteVersion = String(manifest.version).replace(/^v/i, '');
    if (!remoteVersion || remoteVersion === localVersion) return;

    const localDeps = computeLocalDepsHash();
    if (!manifest.depsHash || !localDeps || manifest.depsHash !== localDeps) {
        bootLog('warn', `New release v${remoteVersion} has updated dependencies; redeploy container image to upgrade.`, '[UPDATE]');
        return;
    }

    bootLog('info', `Applying fast ephemeral code overlay v${localVersion} -> v${remoteVersion}...`, '[UPDATE]');
    await performSetup(true, { overlayOnly: true, manifest });
}

function moveFiles(src, dest, { skipNames = null } = {}) {
    const files = fs.readdirSync(src);
    files.forEach((file) => {
        if (skipNames && skipNames.has(file)) return;
        const srcPath = path.join(src, file);
        const destPath = path.join(dest, file);
        try {
            if (fs.existsSync(destPath)) fs.rmSync(destPath, { recursive: true, force: true });
            fs.renameSync(srcPath, destPath);
        } catch (e) {
            fs.cpSync(srcPath, destPath, { recursive: true, force: true });
            fs.rmSync(srcPath, { recursive: true, force: true });
        }
    });
}

/**
 * Automates the downloading, extraction, and initialization of the repository when no local installation is found.
 * Compiles a detailed error report if the procedure fails.
 * @param {boolean} [isUpdate=false] - Flag to indicate if this is an update process.
 * @returns {Promise<void>}
 */
async function performSetup(isUpdate = false, { overlayOnly = false, manifest = null } = {}) {
    setupLog(
        overlayOnly
            ? "Starting fast code-only overlay update..."
            : isUpdate
                ? "Starting auto-updater (do not terminate process)..."
                : "Starting self-bootstrap installer (do not terminate process)...",
        'info',
    );

    const zipPath = path.join(__dirname, 'repo.zip');
    const tempFolder = path.join(__dirname, 'temp_extract_folder');
    const envPath = path.join(__dirname, '.env');
    
    try {
        await downloadReleaseArchive(zipPath, manifest);

        if (!fs.existsSync(zipPath)) throw new Error("Download failed: File not found locally.");
        const stats = fs.statSync(zipPath);
        if (stats.size < 10000) throw new Error("File too small. Link might be broken or quota exceeded.");
        setupLog(`Archive downloaded (${(stats.size / 1024 / 1024).toFixed(2)} MB). Extracting...`, 'info');

        if (fs.existsSync(tempFolder)) fs.rmSync(tempFolder, { recursive: true, force: true });
        fs.mkdirSync(tempFolder);

        let extracted = false;
        let extractionErrors = [];

        try {
            execSync(`unzip -o "${zipPath}" -d "${tempFolder}"`, { stdio: 'pipe' });
            extracted = true;
        } catch (err) {
            extractionErrors.push(`[unzip Error]: ${err.message}\nOutput: ${err.stdout?.toString() || ''}\nStderr: ${err.stderr?.toString() || ''}`);
        }

        if (!extracted) {
            setupLog("System unzip unavailable; falling back to adm-zip...", "warn");
            try {
                if (!fs.existsSync(path.join(__dirname, 'node_modules', 'adm-zip'))) {
                    execSync('npm install adm-zip', { stdio: 'ignore' });
                }
                const AdmZip = (await import('adm-zip')).default;
                const zip = new AdmZip(zipPath);
                zip.extractAllTo(tempFolder, true);
                extracted = true;
            } catch (err) {
                extractionErrors.push(`[adm-zip Error]: ${err.message}`);
            }
        }

        if (!extracted) {
            throw new Error(`Failed to extract the ZIP.\n\nDetails:\n${extractionErrors.join('\n\n')}`);
        }

        let oldEnvObj = {};
        if (isUpdate && fs.existsSync(envPath)) {
            const oldEnvRaw = fs.readFileSync(envPath, 'utf8');
            oldEnvRaw.split(/\r?\n/).forEach(line => {
                const match = line.match(/^([^#\s]+)=(.*)$/);
                if (match) oldEnvObj[match[1]] = match[2];
            });
        }

        setupLog("Applying extracted files...");
        const files = fs.readdirSync(tempFolder);
        let srcDir = tempFolder;
        if (files.length === 1 && fs.lstatSync(path.join(tempFolder, files[0])).isDirectory()) {
            srcDir = path.join(tempFolder, files[0]);
        }
        const skipNames = overlayOnly ? new Set(['.env', 'data', 'node_modules', 'python_runtime']) : new Set(['data']);
        moveFiles(srcDir, __dirname, { skipNames });

        if (isUpdate && Object.keys(oldEnvObj).length > 0 && fs.existsSync(envPath)) {
            let newEnvString = fs.readFileSync(envPath, 'utf8');
            for (const key in oldEnvObj) {
                const regex = new RegExp(`^(${key}=).*$`, 'm');
                if (regex.test(newEnvString)) {
                    const replacement = oldEnvObj[key].replace(/\$/g, '$$$$');
                    newEnvString = newEnvString.replace(regex, `$1${replacement}`);
                }
            }
            fs.writeFileSync(envPath, newEnvString);
            setupLog("Merged existing .env configuration.", "success");
        }

        const envExamplePath = path.join(__dirname, '.env.example');
        if (!fs.existsSync(envPath) && fs.existsSync(envExamplePath)) {
            fs.copyFileSync(envExamplePath, envPath);
            setupLog("Created '.env' from '.env.example' — open '.env' (or 'config.js') to add your bot credentials.", "info");
        }

        fs.rmSync(zipPath, { force: true });
        fs.rmSync(tempFolder, { recursive: true, force: true });

        if (!overlayOnly) {
            setupLog("Installing Node.js dependencies (npm install)...");
            execSync('npm install', { stdio: 'inherit' });
            cleanupWorkspaceCaches();

            setupLog("Verifying Python runtime and dependencies...");
            await ensurePythonEnvironment();
        }

        setupLog(isUpdate ? "Update completed successfully. Restarting bot..." : "Setup completed successfully.", "success");

        if (!isUpdate) {
            setupLog(
                "Next step: Open '.env' (or 'config.js') in your bot folder, fill in BTYPE_MODE and your credentials (SESSION_ID for WA or TELEGRAM_BOT_TOKEN for TG), then restart the server.",
                "warn",
            );
        }

    } catch (error) {
        setupLog(`Setup failed: ${error.message || error}`, 'error');

        if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });
        if (fs.existsSync(tempFolder)) fs.rmSync(tempFolder, { recursive: true, force: true });

        const errorTextPath = path.join(__dirname, 'error_debug.txt');
        let errorReport = "=== AUTO-INSTALLER ERROR LOG ===\n";
        errorReport += setupLogHistory.join('\n');

        fs.writeFileSync(errorTextPath, errorReport);
        bootLog("error", `Error report written to: ${errorTextPath}`, "[SETUP]");
    }
}

/**
 * Searches the system environment for a compatible Python runtime and pip installation.
 * @returns {{cmd: string, version: string}|null} Object containing the executable command and version, or null if not found.
 */
function getSystemPython() {
  const commands = ["python3", "python"];
  for (const cmd of commands) {
    try {
      const output = execSync(`${cmd} --version`, { stdio: 'pipe' }).toString().trim();
      const versionStr = output.split(' ')[1];
      const [major, minor] = versionStr.split('.').map(Number);

      if (major === MINIMUM_PYTHON_MAJOR && minor >= MINIMUM_PYTHON_MINOR) {
        try {
            execSync(`${cmd} -m pip --version`, { stdio: 'ignore' });
            return { cmd, version: versionStr };
        } catch (e) { continue; }
      }
    } catch (e) { continue; }
  }
  return null;
}

/**
 * Constructs the absolute path to the local Python executable based on the operating system.
 * @returns {string} Path to the Python executable.
 */
function getLocalPythonPath() {
  const isWin = os.platform() === 'win32';
  return isWin ? path.join(INSTALL_DIR, 'python.exe') : path.join(INSTALL_DIR, 'bin', 'python3');
}

/**
 * Downloads a generic file using native HTTPS, following redirects if necessary.
 * @param {string} url - The direct download URL.
 * @param {string} dest - The local destination path.
 * @returns {Promise<void>} Resolves when the file is successfully streamed and saved.
 */
const downloadFile = (url, dest) => {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    
    const request = https.get(url, (response) => {

      if (response.statusCode === 302 || response.statusCode === 301) {
        file.close(); 
        downloadFile(response.headers.location, dest).then(resolve).catch(reject);
        return;
      }
      
      if (response.statusCode !== 200) {
        file.close(() => { 
            fs.unlink(dest, () => {});
        });
        reject(new Error(`HTTP Status Code: ${response.statusCode}`));
        return;
      }
      
      response.pipe(file);
      file.on('finish', () => file.close(resolve));
    });
    
    request.on('error', (err) => {
        file.close(() => { 
            fs.unlink(dest, () => {});
        });
        reject(err);
    });
  });
};
  
  /**
   * Validates the currently available Python environment and triggers a local runtime download if a compatible version is missing.
   * @returns {Promise<void>}
   */
  async function ensurePythonEnvironment() {
    if (String(process.env.SKIP_BOOT_PYTHON_SETUP || "").toLowerCase() === "true") {
      bootLog("info", "SKIP_BOOT_PYTHON_SETUP=true; using pre-baked Python environment.", "[PYTHON]");
      return;
    }
    if (!fs.existsSync(INSTALL_DIR) && fs.existsSync("/opt/venv/bin/python")) {
      bootLog("info", "Pre-baked container venv detected (/opt/venv); skipping boot pip install.", "[PYTHON]");
      return;
    }
    if (fs.existsSync(INSTALL_DIR)) {
      try {
        installPackages(getLocalPythonPath());
        return; 
      } catch (e) {
        bootLog("warn", `Local Python runtime corrupted (${e.message}); rebuilding...`, "[PYTHON]");
        fs.rmSync(INSTALL_DIR, { recursive: true, force: true });
      }
    }

    const systemPy = getSystemPython();
    if (systemPy) {
      installPackages(systemPy.cmd);
      return;
    }

    bootLog("warn", "System Python/pip not found; downloading standalone runtime...", "[PYTHON]");
    await downloadRuntime();
  }
  
  /**
   * Downloads and extracts the pre-built, platform-specific standalone Python distribution.
   * @returns {Promise<void>}
   */
  async function downloadRuntime() {
    const platform = os.platform();
    const arch = os.arch();
    let targetTriple = '';
  
    if (platform === 'linux') {
      targetTriple = arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu';
    } else if (platform === 'darwin') {
      targetTriple = arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
    } else if (platform === 'win32') {
      targetTriple = 'x86_64-pc-windows-msvc-shared';
    } else {
      throw new Error(`Unsupported Platform: ${platform} (${arch})`);
    }
  
    const archiveName = `cpython-${PYTHON_VERSION}+${RELEASE_DATE}-${targetTriple}-install_only.tar.gz`;
    const downloadUrl = `https://github.com/astral-sh/python-build-standalone/releases/download/${RELEASE_DATE}/${archiveName}`;
    const archivePath = path.join(TEMP_DIR, 'python_archive.tar.gz');
  
    let attempts = 0;
    while (attempts < 3) {
      try {
        attempts++;
        bootLog("info", `Downloading Python ${PYTHON_VERSION} (attempt ${attempts}/3)...`, "[PYTHON]");
        await downloadFile(downloadUrl, archivePath);
        
        if (!fs.existsSync(INSTALL_DIR)) fs.mkdirSync(INSTALL_DIR);
        
        execSync(`tar -xzf "${archivePath}" -C "${INSTALL_DIR}" --strip-components=1`);
        fs.unlinkSync(archivePath);
        
        installPackages(getLocalPythonPath());
        return;
  
      } catch (error) {
        bootLog("error", `Python install attempt failed: ${error.message}`, "[PYTHON]");
        if (fs.existsSync(archivePath)) fs.unlinkSync(archivePath);
        if (fs.existsSync(INSTALL_DIR)) fs.rmSync(INSTALL_DIR, { recursive: true, force: true });
        if (attempts >= 3) {
          bootLog("error", "Fatal: Unable to install Python runtime.", "[PYTHON]");
          process.exit(1);
        }
        await delay(2000); 
      }
    }
  }
  
  /**
   * Invokes the pip module to install all required Python packages listed in requirements.txt.
   * @param {string} pythonCmd - The command or path used to execute Python.
   */
  /**
   * Reads a single non-secret config key from process.env or root .env
   * without requiring dotenv (index.js must remain zero-dependency).
   */
  function readBootstrapEnv(key) {
    if (process.env[key] !== undefined && String(process.env[key]).trim() !== "") {
      return String(process.env[key]).trim();
    }
    const envFile = path.join(__dirname, ".env");
    if (!fs.existsSync(envFile)) return "";
    try {
      const lines = fs.readFileSync(envFile, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq === -1) continue;
        if (trimmed.slice(0, eq).trim() === key) {
          return trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
        }
      }
    } catch {}
    return "";
  }

  /**
   * Detects whether an NVIDIA CUDA-capable GPU is present on this host.
   * PyTorch CUDA wheels only accelerate NVIDIA GPUs; CPU hosts get slim CPU wheels (~200 MB vs ~5 GB).
   */
  function hasNvidiaGpu() {
    try {
      const out = execSync("nvidia-smi -L", { stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).toString();
      if (/GPU\s+\d+:/i.test(out)) return true;
    } catch {}
    if (os.platform() === "linux") {
      try {
        if (fs.existsSync("/dev/nvidia0")) return true;
      } catch {}
    }
    return false;
  }

  /**
   * Resolves PyTorch target build ("cpu" | "cuda") from PYTHON_TORCH_DEVICE (auto | cpu | cuda).
   */
  function resolveTorchDevice() {
    const raw = readBootstrapEnv("PYTHON_TORCH_DEVICE").toLowerCase();
    if (raw === "cpu") return { target: "cpu", manual: true };
    if (raw === "cuda" || raw === "gpu") return { target: "cuda", manual: true };
    const gpu = hasNvidiaGpu();
    return { target: gpu ? "cuda" : "cpu", manual: false };
  }

  function getRequirementsHash() {
    if (!fs.existsSync(REQUIREMENTS_FILE)) return "none";
    return crypto.createHash("sha256").update(fs.readFileSync(REQUIREMENTS_FILE)).digest("hex").slice(0, 16);
  }

  function getPyStateMarkerPath() {
    if (fs.existsSync(INSTALL_DIR)) return path.join(INSTALL_DIR, ".py_deps_state.json");
    return path.join(__dirname, "data", "cache", "py_deps_state.json");
  }

  /**
   * Fast (~0.2s) ephemeral-safe probe: verifies core Python packages exist and
   * that the installed PyTorch wheel matches the requested CPU/CUDA mode and requirements hash.
   */
  function probePythonEnv(pythonCmd, targetDevice, reqHash) {
    try {
      const probeScript =
        "import torch, transformers, PIL, cv2, requests, bs4; " +
        "print('cuda' if getattr(torch.version, 'cuda', None) else 'cpu')";
      const installedWheel = execSync(`"${pythonCmd}" -c "${probeScript}"`, {
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 15000,
      }).toString().trim();

      const markerPath = getPyStateMarkerPath();
      let marker = null;
      if (fs.existsSync(markerPath)) {
        try { marker = JSON.parse(fs.readFileSync(markerPath, "utf8")); } catch {}
      }

      const matchesWheel = os.platform() === "darwin" ? true : installedWheel === targetDevice;
      const matchesHash = marker?.reqHash === reqHash && marker?.device === targetDevice;
      return { ok: matchesWheel && matchesHash, installedWheel, hasTorch: true };
    } catch {
      return { ok: false, installedWheel: null, hasTorch: false };
    }
  }

  function runPip(pythonCmd, args, envConfig) {
    try {
      execSync(`"${pythonCmd}" -m pip ${args}`, envConfig);
    } catch (e) {
      bootLog("warn", "Retrying pip with --break-system-packages...", "[PYTHON]");
      execSync(`"${pythonCmd}" -m pip ${args} --break-system-packages`, envConfig);
    }
  }

  /**
   * Reclaims leftover workspace caches (npm cache & ffmpeg-static cache)
   * which otherwise consume ~400 MB on panel hosts like HidenCloud.
   */
  function cleanupWorkspaceCaches() {
    try { execSync("npm cache clean --force", { stdio: "ignore", timeout: 15000 }); } catch {}
    const cacheDirs = [
      path.join(__dirname, ".npm", "_cacache"),
      path.join(__dirname, ".cache", "ffmpeg-static-nodejs"),
    ];
    for (const dir of cacheDirs) {
      if (fs.existsSync(dir)) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      }
    }
  }

  /**
   * Verifies and installs Python packages (auto CPU/CUDA PyTorch + requirements.txt).
   * Skips pip on normal restarts when packages & wheel type already match; automatically
   * reinstalls in wiped/ephemeral containers or when PYTHON_TORCH_DEVICE changes.
   *
   * @param {string} pythonCmd - The command or path used to execute Python.
   */
  function installPackages(pythonCmd) {
    try {
      execSync(`"${pythonCmd}" -m pip --version`, { stdio: "ignore" });
    } catch (e) {
      throw new Error("Pip not found in python environment.");
    }

    const { target: targetDevice, manual } = resolveTorchDevice();
    const reqHash = getRequirementsHash();
    const probe = probePythonEnv(pythonCmd, targetDevice, reqHash);

    if (probe.ok) {
      return;
    }

    const modeLabel = manual ? `${targetDevice.toUpperCase()} (manual)` : `${targetDevice.toUpperCase()} (auto)`;
    bootLog("info", `Installing Python dependencies [PyTorch: ${modeLabel}]...`, "[PYTHON]");

    const envConfig = {
      stdio: "pipe",
      env: { ...process.env, TMPDIR: TEMP_DIR, TEMP: TEMP_DIR, TMP: TEMP_DIR },
    };

    // If switching from CUDA -> CPU wheel, purge heavy CUDA/NVIDIA packages first to reclaim ~5 GB
    if (probe.hasTorch && probe.installedWheel === "cuda" && targetDevice === "cpu") {
      bootLog("info", "Switching PyTorch from CUDA to slim CPU build (reclaiming disk space)...", "[PYTHON]");
      try {
        const pkgList = execSync(`"${pythonCmd}" -m pip list --format=freeze`, envConfig).toString();
        const cudaPkgs = pkgList
          .split(/\r?\n/)
          .map((l) => l.split("==")[0].trim())
          .filter((name) => name === "torch" || name === "triton" || name.startsWith("nvidia-"));
        if (cudaPkgs.length > 0) {
          runPip(pythonCmd, `uninstall -y ${cudaPkgs.join(" ")}`, envConfig);
        }
      } catch {}
    }

    // Install PyTorch using CPU-only index on non-GPU Linux/Windows hosts, or standard CUDA wheels when GPU enabled
    const useCpuIndex = targetDevice === "cpu" && os.platform() !== "darwin";
    const torchArgs = useCpuIndex
      ? "install -q --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch"
      : "install -q --no-cache-dir torch";
    runPip(pythonCmd, torchArgs, envConfig);

    if (fs.existsSync(REQUIREMENTS_FILE)) {
      runPip(pythonCmd, `install -q --no-cache-dir -r "${REQUIREMENTS_FILE}"`, envConfig);
    }

    try {
      const markerPath = getPyStateMarkerPath();
      fs.mkdirSync(path.dirname(markerPath), { recursive: true });
      fs.writeFileSync(
        markerPath,
        JSON.stringify({ device: targetDevice, reqHash, updatedAt: new Date().toISOString() }, null, 2),
      );
    } catch {}

    bootLog("success", `Python environment ready [PyTorch: ${targetDevice.toUpperCase()}].`, "[PYTHON]");
  }
  
  /**
   * Validates that the active Node.js and NPM environments meet the defined operational prerequisites.
   * Exits the process if criteria are unmet.
   * @returns {Promise<void>}
   */
  async function checkSystemRequirements() {
    let MINIMUM_NODE_VERSION = 20;
    let MINIMUM_NPM_VERSION = 10;
  
    const configPath = path.join(__dirname, "config.js");
  
    if (fs.existsSync(configPath)) {
      try {
          const { default: Cg } = await import("#config");
          MINIMUM_NODE_VERSION = Cg.MINIMUM_NODE_VERSION || MINIMUM_NODE_VERSION;
          MINIMUM_NPM_VERSION = Cg.MINIMUM_NPM_VERSION || MINIMUM_NPM_VERSION;
      } catch (e) {}
    }
  
    const currentNodeVersion = parseInt(process.version.slice(1).split('.')[0], 10);
    if (currentNodeVersion < MINIMUM_NODE_VERSION) {
      bootLog("error", `Node.js version mismatch (required >= v${MINIMUM_NODE_VERSION}, found ${process.version}).`);
      process.exit(1);
    }

    try {
      const currentNpmVersion = parseInt(execSync("npm -v").toString().trim().split(".")[0], 10);
      if (currentNpmVersion < MINIMUM_NPM_VERSION) {
        bootLog("error", `NPM version mismatch (required >= v${MINIMUM_NPM_VERSION}, found v${currentNpmVersion}).`);
        process.exit(1);
      }
    } catch (error) {
      bootLog("error", "Failed to detect NPM version.");
      process.exit(1);
    }
  }
  
  /**
   * Starts the application entry point using the Node cluster module, handling auto-restarts and missing modules.
   * @param {string} file - The file path of the server entry point.
   * @param {string} [newArgs=""] - Optional custom arguments to pass into the cluster runtime.
   * @returns {Promise<void>}
   */
  async function start(file, newArgs = "") {
    if (isRunning) return;
    isRunning = true;
    
    if (restartTimer) clearTimeout(restartTimer);
  
    if (!fs.existsSync(path.join(__dirname, 'node_modules'))) {
        bootLog("info", "node_modules missing; running npm install...");
        try { execSync('npm install', { stdio: 'inherit' }); } catch (e) {}
        cleanupWorkspaceCaches();
    } else if (fs.existsSync(path.join(__dirname, '.npm', '_cacache')) || fs.existsSync(path.join(__dirname, '.cache', 'ffmpeg-static-nodejs'))) {
        cleanupWorkspaceCaches();
    }
  
    const args = [path.join(__dirname, file), newArgs, ...process.argv.slice(2)];
    cluster.setupPrimary({ exec: path.join(__dirname, file), args: args.slice(1) });
    let runtime = cluster.fork();
    let intentionalStop = false;
  
  restartTimer = setTimeout(() => {
      if (!runtime.isDead()) {
          runtime.emit("message", ["reset", "--auto-restart"]); 
      }
  }, 48 * 60 * 60 * 1000); 

    runtime.on("message", async (data) => {
      if (!data || intentionalStop) return;
      if (data[0] === "reset") {
          intentionalStop = true;
          if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
          runtime.process.exitCode = 0;
          try { runtime.kill(); } catch {}
          isRunning = false;
          await delay(800);
          start(file, data[1] || "");
      }
      
      if (data[0] === "update") {
          intentionalStop = true;
          if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
          runtime.process.exitCode = 0;
          try { runtime.kill(); } catch {}
          isRunning = false;
          const overlayOnly = data[1] === "--overlay";
          bootLog("info", overlayOnly ? "Applying fast code-only overlay update..." : "Remote update triggered; applying update...", "[UPDATE]");
          await performSetup(true, { overlayOnly });
          start(file, overlayOnly ? "" : (data[1] || ""));
      }
    });
    
    runtime.on("exit", async (code) => {
      if (intentionalStop) return;
      isRunning = false;
      if (code === null) {
        const now = Date.now();
        while (crashTimestamps.length > 0 && now - crashTimestamps[0] > 60_000) {
          crashTimestamps.shift();
        }
        crashTimestamps.push(now);
        if (crashTimestamps.length > MAX_RESTARTS_PER_MIN) {
          bootLog(
            "error",
            `Crash-loop circuit breaker tripped (${crashTimestamps.length} worker crashes within 60s, limit ${MAX_RESTARTS_PER_MIN}). Halting auto-restarts — fix the error above and restart.`,
            "[BOOT]",
          );
          return;
        }
        bootLog("warn", `Worker exited unexpectedly (code: null); restarting in 30s (${crashTimestamps.length}/${MAX_RESTARTS_PER_MIN} within 60s)...`);
        await delay(30000);
        if (isRunning) return;
        start(fs.existsSync(path.join(__dirname, "main.js")) ? "./main.js" : "./server.js");
        return;
      }
      if (code === 0) return;
      if (code === 78) {
        bootLog(
          "warn",
          "Paused waiting for setup — edit '.env' or 'config.js' (save to auto-start, or restart the server after setting host Environment Variables).",
          "[SETUP]",
        );
        const watchTargets = [path.join(__dirname, ".env"), path.join(__dirname, "config.js"), args[0]];
        const onConfigSaved = () => {
          for (const target of watchTargets) fs.unwatchFile(target, onConfigSaved);
          bootLog("info", "Configuration change detected; starting bot...", "[SETUP]");
          start(file);
        };
        for (const target of watchTargets) {
          fs.watchFile(target, { interval: 1500 }, onConfigSaved);
        }
        return;
      }

      bootLog("error", `Worker exited with code ${code}.`);
      fs.watchFile(args[0], () => { fs.unwatchFile(args[0]); start(file); });
    });
  }
  
/**
 * Core Execution Flow initialization. Validates requirements, prepares Python, and boots the environment or initiates setup.
 */
await checkSystemRequirements();

const entryFile = fs.existsSync(path.join(__dirname, 'main.js'))
  ? './main.js'
  : (fs.existsSync(path.join(__dirname, 'server.js')) ? './server.js' : null);

function detectLowMemoryContainer() {
    try {
      const raw = fs.readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim();
      if (raw && raw !== "max") {
        const mb = Math.floor(Number(raw) / (1024 * 1024));
        if (Number.isFinite(mb) && mb > 0 && mb <= 640) return mb;
      }
    } catch {}
    try {
      const raw = fs.readFileSync("/sys/fs/cgroup/memory/memory.limit_in_bytes", "utf8").trim();
      const bytes = Number(raw);
      if (Number.isFinite(bytes) && bytes > 0 && bytes < 1e15) {
        const mb = Math.floor(bytes / (1024 * 1024));
        if (mb > 0 && mb <= 640) return mb;
      }
    } catch {}
    return null;
}

if (entryFile) {
    await checkEphemeralBootOverlay();
    await ensurePythonEnvironment();

    const lowRamMb = detectLowMemoryContainer();
    const forceSingle = String(process.env.DOCKER_SINGLE_PROCESS || "").toLowerCase() === "true";
    const forceCluster = String(process.env.DOCKER_SINGLE_PROCESS || "").toLowerCase() === "false";
    const useSingleProcess =
      (forceSingle || (!forceCluster && lowRamMb !== null)) &&
      fs.existsSync(path.join(__dirname, "node_modules"));

    if (useSingleProcess) {
      bootLog(
        "info",
        `Single-process container mode active${lowRamMb ? ` (${lowRamMb} MB RAM container)` : ""}; launching ${entryFile} directly to save RAM.`,
        "[BOOT]",
      );
      await import(pathToFileURL(path.join(__dirname, entryFile)).href);
    } else {
      start(entryFile);
    }
} else {
    if (fs.existsSync(path.join(__dirname, 'repo.zip'))) {
        fs.rmSync(path.join(__dirname, 'repo.zip'));
    }
    await performSetup();
}
