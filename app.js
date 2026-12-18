"use strict";

const elements = {
  audioDetails: document.querySelector("#audio-details"),
  audioInput: document.querySelector("#audio-input"),
  deviceState: document.querySelector("#device-state"),
  errorMessage: document.querySelector("#error-message"),
  networkStatus: document.querySelector("#network-status"),
  recordButton: document.querySelector("#record-button"),
  recordingCount: document.querySelector("#recording-count"),
  recordingTime: document.querySelector("#recording-time"),
  recordingsList: document.querySelector("#recordings-list"),
  recordState: document.querySelector("#record-state"),
  refreshDevices: document.querySelector("#refresh-devices"),
};

const DB_NAME = "usb-audio-recorder";
const STORE_NAME = "recordings";
const DB_VERSION = 1;
let db;
let recorder;
let activeStream;
let recordingChunks = [];
let recordingStartedAt = 0;
let timerInterval;
let currentObjectUrls = [];

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(STORE_NAME, { keyPath: "id", autoIncrement: true });
      store.createIndex("createdAt", "createdAt");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("データベースを開けませんでした。"));
  });
}

function storeRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("録音データを保存できませんでした。"));
  });
}

function showError(message) {
  elements.errorMessage.textContent = message;
  elements.errorMessage.hidden = false;
}

function clearError() {
  elements.errorMessage.textContent = "";
  elements.errorMessage.hidden = true;
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainder = total % 60;
  return [hours, minutes, remainder].map((part) => String(part).padStart(2, "0")).join(":");
}

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getFileExtension(type) {
  if (type.includes("mp4")) return "m4a";
  if (type.includes("ogg")) return "ogg";
  return "webm";
}

function getSupportedMimeType() {
  if (typeof MediaRecorder === "undefined") return "";
  const candidates = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus", "audio/webm"];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) || "";
}

async function refreshDevices() {
  clearError();
  if (!navigator.mediaDevices?.getUserMedia || !navigator.mediaDevices?.enumerateDevices) {
    showError("このブラウザーでは音声入力を利用できません。Chromeの最新版をお使いください。");
    return;
  }
  elements.refreshDevices.disabled = true;
  try {
    const permissionStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    permissionStream.getTracks().forEach((track) => track.stop());
    const devices = await navigator.mediaDevices.enumerateDevices();
    const inputs = devices.filter((device) => device.kind === "audioinput");
    const previousValue = elements.audioInput.value;
    elements.audioInput.replaceChildren();
    if (inputs.length === 0) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "入力デバイスが見つかりません";
      elements.audioInput.append(option);
      elements.audioInput.disabled = true;
      elements.recordButton.disabled = true;
      elements.deviceState.textContent = "入力なし";
      elements.deviceState.classList.remove("is-ready");
      elements.audioDetails.textContent = "USB入力を接続して再確認してください";
      return;
    }

    for (const [index, device] of inputs.entries()) {
      const option = document.createElement("option");
      option.value = device.deviceId;
      option.textContent = device.label || `オーディオ入力 ${index + 1}`;
      elements.audioInput.append(option);
    }
    if (inputs.some((device) => device.deviceId === previousValue)) {
      elements.audioInput.value = previousValue;
    }
    elements.audioInput.disabled = false;
    elements.recordButton.disabled = false;
    elements.deviceState.textContent = `${inputs.length}件の入力`;
    elements.deviceState.classList.add("is-ready");
    updateAudioDetails();
  } catch (error) {
    if (error.name === "NotAllowedError" || error.name === "PermissionDeniedError") {
      showError("マイクの使用が許可されていません。ブラウザーのサイト設定でマイクを許可してください。");
    } else if (error.name === "NotFoundError" || error.name === "DevicesNotFoundError") {
      showError("音声入力が見つかりません。USB機器の接続とAndroidの認識状態をご確認ください。");
    } else {
      showError(`入力デバイスを確認できませんでした: ${error.message || "不明なエラー"}`);
    }
    elements.deviceState.textContent = "確認できません";
    elements.deviceState.classList.remove("is-ready");
  } finally {
    elements.refreshDevices.disabled = false;
  }
}

function updateAudioDetails() {
  const selected = elements.audioInput.selectedOptions[0];
  if (!selected || !selected.value) {
    elements.audioDetails.textContent = "入力を選択してください";
    return;
  }
  elements.audioDetails.textContent = selected.textContent;
}

function setRecordingUi(isRecording) {
  elements.recordButton.classList.toggle("is-recording", isRecording);
  elements.recordButton.querySelector("span:last-child").textContent = isRecording ? "録音停止" : "録音開始";
  elements.recordState.classList.toggle("is-recording", isRecording);
  elements.recordState.lastChild.textContent = isRecording ? "録音中" : "待機中";
}

async function startRecording() {
  clearError();
  if (typeof MediaRecorder === "undefined") {
    showError("このブラウザーは録音に対応していません。Chromeの最新版をお使いください。");
    return;
  }
  elements.recordButton.disabled = true;
  try {
    const selectedDeviceId = elements.audioInput.value;
    const audio = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    };
    if (selectedDeviceId) audio.deviceId = { exact: selectedDeviceId };
    activeStream = await navigator.mediaDevices.getUserMedia({ audio });
    const mimeType = getSupportedMimeType();
    recorder = mimeType ? new MediaRecorder(activeStream, { mimeType }) : new MediaRecorder(activeStream);
    recordingChunks = [];
    recorder.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0) recordingChunks.push(event.data);
    });
    recorder.addEventListener("error", (event) => {
      const message = event.error?.message || "録音中にエラーが発生しました。";
      showError(message);
      if (recorder?.state === "recording") recorder.stop();
    });
    recorder.addEventListener("stop", saveRecording, { once: true });
    activeStream.getAudioTracks()[0]?.addEventListener("ended", () => {
      if (recorder?.state === "recording") {
        showError("音声入力が切断されました。録音を停止します。");
        recorder.stop();
      }
    }, { once: true });
    recorder.start(1000);
    recordingStartedAt = Date.now();
    elements.recordingTime.value = "00:00:00";
    timerInterval = window.setInterval(() => {
      elements.recordingTime.value = formatDuration((Date.now() - recordingStartedAt) / 1000);
    }, 250);
    setRecordingUi(true);
    elements.audioInput.disabled = true;
    elements.refreshDevices.disabled = true;
  } catch (error) {
    if (error.name === "NotAllowedError" || error.name === "PermissionDeniedError") {
      showError("マイクの使用が許可されていません。ブラウザーのサイト設定でマイクを許可してください。");
    } else if (error.name === "NotFoundError" || error.name === "OverconstrainedError") {
      showError("選択した入力が利用できません。機器を接続し直して入力を再確認してください。");
    } else if (error.name === "NotReadableError") {
      showError("入力を開始できません。ほかのアプリが使用中でないか確認してください。");
    } else {
      showError(`録音を開始できませんでした: ${error.message || "不明なエラー"}`);
    }
    activeStream?.getTracks().forEach((track) => track.stop());
    activeStream = undefined;
  } finally {
    elements.recordButton.disabled = false;
  }
}

function stopRecording() {
  if (recorder?.state === "recording") recorder.stop();
  window.clearInterval(timerInterval);
  elements.recordingTime.value = formatDuration((Date.now() - recordingStartedAt) / 1000);
  setRecordingUi(false);
  elements.audioInput.disabled = false;
  elements.refreshDevices.disabled = false;
  elements.recordButton.disabled = true;
}

async function saveRecording() {
  const type = recorder?.mimeType || recordingChunks[0]?.type || "audio/webm";
  const blob = new Blob(recordingChunks, { type });
  const stream = activeStream;
  activeStream = undefined;
  stream?.getTracks().forEach((track) => track.stop());
  recorder = undefined;
  recordingChunks = [];
  elements.recordButton.disabled = true;

  if (blob.size === 0) {
    showError("録音データが空のため保存できませんでした。");
    elements.recordButton.disabled = elements.audioInput.disabled;
    return;
  }
  const createdAt = new Date(recordingStartedAt);
  const name = `USB録音_${createdAt.toLocaleString("ja-JP", { hour12: false }).replace(/[/: ]/g, "-")}.${getFileExtension(type)}`;
  const recording = {
    name,
    blob,
    type,
    duration: Math.max(0, Math.round((Date.now() - recordingStartedAt) / 1000)),
    size: blob.size,
    createdAt: recordingStartedAt,
  };
  try {
    await storeRequest(db.transaction(STORE_NAME, "readwrite").objectStore(STORE_NAME).add(recording));
    await renderRecordings();
  } catch (error) {
    showError(`録音を端末に保存できませんでした: ${error.message || "保存領域が不足している可能性があります。"}`);
  } finally {
    elements.recordButton.disabled = elements.audioInput.disabled;
  }
}

function createRecordingCard(recording) {
  const card = document.createElement("article");
  card.className = "recording-card";

  const top = document.createElement("div");
  top.className = "recording-card-top";
  const text = document.createElement("div");
  text.style.minWidth = "0";
  const title = document.createElement("h3");
  title.className = "recording-name";
  title.textContent = recording.name;
  title.title = recording.name;
  const meta = document.createElement("p");
  meta.className = "recording-meta";
  meta.textContent = `${new Date(recording.createdAt).toLocaleString("ja-JP")} · ${formatDuration(recording.duration)} · ${formatBytes(recording.size)}`;
  text.append(title, meta);

  const deleteButton = document.createElement("button");
  deleteButton.className = "delete-button";
  deleteButton.type = "button";
  deleteButton.textContent = "削除";
  deleteButton.setAttribute("aria-label", `${recording.name}を削除`);
  deleteButton.addEventListener("click", async () => {
    try {
      await storeRequest(db.transaction(STORE_NAME, "readwrite").objectStore(STORE_NAME).delete(recording.id));
      await renderRecordings();
    } catch (error) {
      showError(`録音を削除できませんでした: ${error.message || "不明なエラー"}`);
    }
  });
  top.append(text, deleteButton);

  const audio = document.createElement("audio");
  audio.controls = true;
  audio.preload = "metadata";
  const objectUrl = URL.createObjectURL(recording.blob);
  currentObjectUrls.push(objectUrl);
  audio.src = objectUrl;

  const download = document.createElement("a");
  download.className = "download-link";
  download.href = objectUrl;
  download.download = recording.name;
  download.textContent = "ダウンロード";
  card.append(top, audio, download);
  return card;
}

async function renderRecordings() {
  currentObjectUrls.forEach((url) => URL.revokeObjectURL(url));
  currentObjectUrls = [];
  const recordings = await storeRequest(db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).getAll());
  recordings.sort((a, b) => b.createdAt - a.createdAt);
  elements.recordingsList.replaceChildren();
  elements.recordingCount.textContent = `${recordings.length}件`;
  if (recordings.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    const icon = document.createElement("span");
    icon.className = "empty-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "♫";
    const message = document.createElement("p");
    message.textContent = "録音はまだありません";
    const hint = document.createElement("span");
    hint.textContent = "録音を停止すると、ここに保存されます。";
    empty.append(icon, message, hint);
    elements.recordingsList.append(empty);
    return;
  }
  recordings.forEach((recording) => elements.recordingsList.append(createRecordingCard(recording)));
}

function updateNetworkStatus() {
  const online = navigator.onLine;
  elements.networkStatus.textContent = online ? "オンライン" : "オフライン";
  elements.networkStatus.parentElement.classList.toggle("is-offline", !online);
}

elements.refreshDevices.addEventListener("click", refreshDevices);
elements.audioInput.addEventListener("change", updateAudioDetails);
elements.recordButton.addEventListener("click", () => {
  if (recorder?.state === "recording") stopRecording();
  else startRecording();
});
window.addEventListener("online", updateNetworkStatus);
window.addEventListener("offline", updateNetworkStatus);
window.addEventListener("pagehide", () => currentObjectUrls.forEach((url) => URL.revokeObjectURL(url)));

async function initialize() {
  updateNetworkStatus();
  try {
    db = await openDatabase();
    await renderRecordings();
  } catch (error) {
    showError(`端末内の保存領域を利用できません: ${error.message || "不明なエラー"}`);
    elements.refreshDevices.disabled = true;
  }

  if ("serviceWorker" in navigator && window.isSecureContext) {
    navigator.serviceWorker.register("./sw.js").catch((error) => {
      console.error("Service worker registration failed:", error);
    });
  }
}

initialize();
