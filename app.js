// === 全局状态 ===
let currentPath = "/";
let mtu = 185;
let chunkSize = 182;
let uploadState = null;
let lastDonePath = "";

// ====== UUID（与固件一致） ======
const UUID = {
    service: "19b10000-e8f2-537e-4f6c-d104768a1214",
    ctrl: "19b10001-e8f2-537e-4f6c-d104768a1214",
    data: "19b10002-e8f2-537e-4f6c-d104768a1214",
    prog: "19b10003-e8f2-537e-4f6c-d104768a1214",
};

const $ = sel => document.querySelector(sel);
const $$ = sel => Array.from(document.querySelectorAll(sel));

function log(line) {
    const el = $("#status");
    const t = new Date().toTimeString().slice(0, 8);
    el.innerHTML = `${t}  ${line}<br>` + el.innerHTML;
}
function setConnectedUI(connected, name = "未连接") {
    $("#devName").textContent = connected ? name : "未连接";
    $("#btnUpload").disabled = !connected;
    $("#btnRefresh").disabled = !connected;
    $("#btnUp").disabled = !connected;
}
function setProgress(pct) {
    const pg = $("#progress");
    pg.value = Math.max(0, Math.min(100, Math.round(pct)));
}

// === 蓝牙句柄 ===
let device, gatt, svc, chrCtrl, chrData, chrProg;

// === blob 组包器：id -> { type, total, rcv, parts[] }
const blobs = new Map();

/* ---------------- 工具：安全解析 / Base64 / JSON 修复 ---------------- */
function sliceBraces(raw) {
    if (typeof raw !== "string") return null;
    const i = raw.indexOf("{");
    const j = raw.lastIndexOf("}");
    if (i < 0 || j < i) return null;
    return raw.slice(i, j + 1);
}

function safeParseJSON(raw) {
    const s = sliceBraces(raw);
    if (!s) return null;
    try { return JSON.parse(s); } catch { return null; }
}

// 更稳健的 Base64 解码（去空白 + 自动补齐 padding）
function b64decode(b64) {
    if (!b64) return "";
    b64 = String(b64).replace(/\s+/g, "");
    const pad = b64.length % 4;
    if (pad) b64 += "=".repeat(4 - pad);
    return atob(b64);
}

// 修复可能不完整/带控制字符的 JSON 字符串
function repairJsonString(s) {
    if (typeof s !== "string") return s;
    // 去掉控制字符（含 \r \n \0 等）
    s = s.replace(/[\x00-\x1F]+/g, "");
    s = s.trim();

    // 去掉 “, } / , ]” 这类尾随逗号
    s = s.replace(/,(\s*[}\]])/g, "$1");

    // 计算括号数量并补齐
    const openObj = (s.match(/{/g) || []).length;
    const closeObj = (s.match(/}/g) || []).length;
    const openArr = (s.match(/\[/g) || []).length;
    const closeArr = (s.match(/]/g) || []).length;

    if (closeArr < openArr) s += "]".repeat(openArr - closeArr);
    if (closeObj < openObj) s += "}".repeat(openObj - closeObj);

    return s;
}

// 合并并解析目录 blob
function commitAndRenderList(rec, idForLog = "?") {
    try {
        // 确保顺序 / 无洞
        const total = rec.total >>> 0;
        const parts = new Array(total);
        for (let i = 0; i < total; i++) {
            const piece = rec.parts[i];
            if (typeof piece !== "string") {
                queueMicrotask(() => commitAndRenderList(rec, idForLog));
                return;
            }
            parts[i] = piece;
        }

        const b64 = parts.join("");
        let jsonStr = b64decode(b64);

        jsonStr = repairJsonString(jsonStr);

        let listJson = null;
        try {
            listJson = JSON.parse(jsonStr);
        } catch {
            const sliced = sliceBraces(jsonStr);
            if (sliced) {
                try { listJson = JSON.parse(sliced); } catch { }
            }
        }

        if (!listJson) throw new Error("Decoded JSON invalid");

        renderList(listJson);
        log(`收到目录，共 ${listJson.entries?.length || 0} 条。`);
    } catch (e) {
        console.warn(
            "目录 JSON 解析失败（截断展示）：",
            (rec.parts && rec.parts.length ? (rec.parts.join("").slice(0, 120)) : ""),
            e
        );
    }
}

/* ---------------- 列表渲染 ---------------- */
function renderList(listJson) {
    currentPath = listJson.path || "/";

    const ul = $("#fileList");
    ul.innerHTML = "";

    // 上级目录
    if (currentPath !== "/") {
        const li = document.createElement("li");
        li.innerHTML = `
      <div class="file-info">
        <strong>..</strong>
        <span class="file-size">返回上级</span>
      </div>`;
        li.style.cursor = "pointer";
        li.onclick = () => requestList(parentPath(currentPath));
        ul.appendChild(li);
    }

    for (const e of (listJson.entries || [])) {
        const li = document.createElement("li");

        const info = document.createElement("div");
        info.className = "file-info";
        const sizeText = e.isDir ? "[DIR]" : (typeof e.size === "number" ? `${e.size} B` : "-");
        info.innerHTML = `<strong>${e.name}</strong> <span class="file-size">${sizeText}</span>`;

        const actions = document.createElement("div");
        actions.className = "file-actions";

        if (e.isDir) {
            const btnEnter = document.createElement("button");
            btnEnter.textContent = "进入";
            btnEnter.onclick = () => requestList(joinPath(currentPath, e.name));
            actions.appendChild(btnEnter);
        } else {
            const btnDel = document.createElement("button");
            btnDel.textContent = "删除";
            btnDel.className = "delete";
            btnDel.onclick = () => deleteFile(joinPath(currentPath, e.name));
            actions.appendChild(btnDel);

            const btnRename = document.createElement("button");
            btnRename.textContent = "重命名";
            btnRename.onclick = async () => {
                const newName = prompt("新的文件名：", e.name);
                if (!newName || newName === e.name) return;
                await renameFile(joinPath(currentPath, e.name), joinPath(currentPath, newName));
            };
            actions.appendChild(btnRename);
        }

        li.appendChild(info);
        li.appendChild(actions);
        ul.appendChild(li);
    }

    if (!listJson.entries || listJson.entries.length === 0) {
        const li = document.createElement("li");
        li.innerHTML = `<em>（空目录）</em>`;
        ul.appendChild(li);
    }
}

function parentPath(p) {
    if (!p || p === "/") return "/";
    const seg = p.endsWith("/") ? p.slice(0, -1) : p;
    const i = seg.lastIndexOf("/");
    if (i <= 0) return "/";
    return seg.slice(0, i) + "/";
}
function joinPath(base, name) {
    if (!base || base === "/") return "/" + name;
    return (base.endsWith("/") ? base : base + "/") + name;
}

/* ---------------- 连接 / 指令 ---------------- */
async function connect() {
    try {
        device = await navigator.bluetooth.requestDevice({ filters: [{ services: [UUID.service] }] });
        gatt = await device.gatt.connect();
        svc = await gatt.getPrimaryService(UUID.service);
        chrCtrl = await svc.getCharacteristic(UUID.ctrl);
        chrData = await svc.getCharacteristic(UUID.data);
        chrProg = await svc.getCharacteristic(UUID.prog);

        await chrProg.startNotifications();
        chrProg.addEventListener("characteristicvaluechanged", onIndicate);

        setConnectedUI(true, device.name || "ESP32-C3");
        log("连接完成，获取 MTU…");

        await sendJSON(chrCtrl, { op: "info" });
        await requestList("/");
    } catch (e) {
        console.error(e);
        log("❌ 连接失败");
    }
}

async function sendJSON(chr, obj) {
    const s = JSON.stringify(obj);
    await chr.writeValue(new TextEncoder().encode(s));
}
async function requestList(path = "/") {
    log(`请求文件列表… [${path}]`);
    await sendJSON(chrCtrl, { op: "list", path });
}
async function deleteFile(path) {
    log(`删除请求: ${path}`);
    await sendJSON(chrCtrl, { op: "delete", path });
}
async function renameFile(oldPath, newPath) {
    log(`重命名: ${oldPath} → ${newPath}`);
    await sendJSON(chrCtrl, { op: "rename", old: oldPath, new: newPath });
}

/* ---------------- 指示回调 ---------------- */
function onIndicate(ev) {
    const raw = new TextDecoder().decode(ev.target.value);

    // 先宽容解析一次
    const msg = safeParseJSON(raw);
    if (!msg) {
        console.warn("解析指示失败:", raw);
        return;
    }

    // 1) MTU
    if (typeof msg.mtu === "number") {
        mtu = msg.mtu;
        chunkSize = Math.max(20, Math.min(512, mtu - 3));
        $("#chunkSize").value = chunkSize;
        log(`自适应 MTU: ${mtu} → 分片大小设为 ${chunkSize} 字节`);
        return;
    }

    // 2) 目录分片
    if (msg.op === "blob" && msg.type === "list") {
        let rec = blobs.get(msg.id);
        if (!rec) {
            rec = { type: "list", total: msg.total >>> 0, rcv: 0, parts: [] };
            blobs.set(msg.id, rec);
        }
        rec.parts[msg.seq >>> 0] = msg.data; // 允许乱序
        rec.rcv++;
        return;
    }

    // 2b) 提交：尝试修复并渲染
    if (msg.op === "blob_commit" && msg.type === "list") {
        const rec = blobs.get(msg.id);
        if (!rec) return;
        blobs.delete(msg.id);
        commitAndRenderList(rec, msg.id);
        return;
    }

    // 3) 状态
    if (msg.op === "status") {
        log(`${msg.success ? "✅" : "❌"} ${msg.message || ""}`);
        return;
    }

    // 4) 上传进度
    if (typeof msg.received === "number") {
        if (uploadState && uploadState.total) {
            setProgress((msg.received / uploadState.total) * 100);
        } else if (msg.done) {
            setProgress(100);
        }
        if (msg.done && msg.path) {
            if (msg.path !== lastDonePath) {
                log(`设备完成保存: ${msg.path}`);
                lastDonePath = msg.path;
            }
            requestList(currentPath);
        }
        return;
    }
}

/* ---------------- 上传 ---------------- */
async function upload() {
    const file = $("#fileInput").files[0];
    if (!file) { log("请选择文件"); return; }

    // 自适应 chunkSize
    const uiChunk = parseInt($("#chunkSize").value, 10);
    chunkSize = Math.max(20, Math.min(512, uiChunk || (mtu - 3)));

    const rawName = ($("#saveName").value || file.name).trim();
    // 基本清理：去掉开头的斜杠，防止 .. 上跳
    const cleanName = rawName.replace(/^\/*/, "").replace(/\.\./g, "");
    // 拼成目标完整路径（根目录就 "/xx"；子目录就 "/dir/xx"）
    const targetPath = cleanName.startsWith("/")
        ? cleanName
        : (currentPath === "/" ? `/${cleanName}` : `${currentPath.replace(/\/?$/, "/")}${cleanName}`);
    const normalizedPath = targetPath.replace(/\/{2,}/g, "/"); // 去重斜杠

    // 告知固件保存到“含路径的 name”
    await sendJSON(chrCtrl, { op: "begin", name: normalizedPath, size: file.size });

    uploadState = { total: file.size, sent: 0 };
    setProgress(0);

    const reader = file.stream().getReader();
    while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        for (let offset = 0; offset < value.length; offset += chunkSize) {
            const chunk = value.slice(offset, offset + chunkSize);
            await chrData.writeValue(chunk);
            uploadState.sent += chunk.length;
            setProgress((uploadState.sent / uploadState.total) * 100);
        }
    }
    setProgress((uploadState.sent / uploadState.total) * 100);

    await sendJSON(chrCtrl, { op: "end" });
    log("END 发送完成");
}

/* ---------------- 刷新 ---------------- */
async function refreshList() { await requestList(currentPath); }

/* ---------------- 事件绑定 ---------------- */
$("#btnScan").addEventListener("click", connect);
$("#btnRefresh").addEventListener("click", refreshList);
$("#btnUpload").addEventListener("click", upload);
$("#btnUp").addEventListener("click", () => requestList(parentPath(currentPath)));
