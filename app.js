const sourceSelect = document.getElementById('sourceSelect');
const cameraRow = document.getElementById('cameraRow');
const micRow = document.getElementById('micRow');
const cameraSelect = document.getElementById('cameraSelect');
const micSelect = document.getElementById('micSelect');
const aspect = document.getElementById('ratio');
const filter = document.getElementById('filter');
const startBtn = document.getElementById('startBtn');
const container = document.getElementById('container');
const menu = document.getElementById('menu');
const sidebar = document.getElementById('sidebar');
const sidebarToggle = document.getElementById('sidebarToggle');
const fullscreenBtn = document.getElementById('fullscreenBtn');
const fpsDiv = document.getElementById('fps');
const volumeSlider = document.getElementById('volume');
const audioDelaySlider = document.getElementById('audioDelay');
const audioDelayVal = document.getElementById('audioDelayVal');
const video = document.getElementById('video');
const canvas = document.getElementById('canvas');

// ── UI inactivity ────────────────────────────────────────────────────────────
let streamActive = false;
let uiVisible = true;
let hideTimerId = null;
let fpsReceived = false;

function hideUI() {
	uiVisible = false;
	sidebarToggle.style.display = 'none';
	fullscreenBtn.style.display = 'none';
	sidebar.style.display = 'none';
	fpsDiv.style.display = 'none';
	document.body.style.cursor = 'none';
}

function showUI() {
	if (!uiVisible) {
		uiVisible = true;
		sidebarToggle.style.display = 'block';
		fullscreenBtn.style.display = 'block';
		if (fpsReceived) fpsDiv.style.display = 'block';
		document.body.style.cursor = '';
	}
	clearTimeout(hideTimerId);
	hideTimerId = setTimeout(hideUI, 3000);
}

document.addEventListener('mousemove', () => {
	if (streamActive) showUI();
});

// ── Fullscreen ───────────────────────────────────────────────────────────────
fullscreenBtn.addEventListener('click', () => {
	if (!document.fullscreenElement) {
		document.documentElement.requestFullscreen();
	} else {
		document.exitFullscreen();
	}
});

let videoStream;
let audioStream;
let gl;
let program;
let positionBuffer;
let texCoordBuffer;
let texture;
let timeLocation = null; // u_time do filtro atual (null nos filtros sem grao)

// Object to store loaded shaders
const filters = {};

// Filtros que usam o video em 1920x1080 direto, sem o downscale de 854x480
const FULL_RES_FILTERS = ['original', 'revive', 'reviveaa'];
function isFullRes(name) { return FULL_RES_FILTERS.includes(name); }

// Vertex shader - vsSource
let vsSource = null;

// Load shader from file
async function loadShader(name) {
	const response = await fetch(`shaders/${name}.glsl`, { cache: 'no-cache' });
	return await response.text();
}

// Load all shaders
async function loadAllShaders() {
	const shaderNames = [
		'vertex',
		'original',
		'downscale',
		'crt',
		'crtgrainy',
		'blurrycrt',
		'blurrygrainycrt',
		'sharpen',
		'grainy',
		'fxaa'
	];

	for (const name of shaderNames) {
		if (name === 'vertex') {
			vsSource = await loadShader(name);
		} else {
			filters[name] = await loadShader(name);
		}
	}

	// Revive = passthrough full-res; o saturate/brightness vem do CSS (.revive / .reviveaa)
	filters.revive = filters.original;
	filters.reviveaa = filters.fxaa;
}

function createShader(gl, type, source) {
	const shader = gl.createShader(type);
	gl.shaderSource(shader, source);
	gl.compileShader(shader);
	return shader;
}

// Nao consulta o status aqui: a consulta trava a thread ate o driver terminar de compilar.
// Quem confere e checkProgram, no primeiro uso do filtro.
function createProgram(gl, vsSource, fsSource) {
	const program = gl.createProgram();
	gl.attachShader(program, createShader(gl, gl.VERTEX_SHADER, vsSource));
	gl.attachShader(program, createShader(gl, gl.FRAGMENT_SHADER, fsSource));
	gl.linkProgram(program);
	return program;
}

function checkProgram(prog) {
	if (gl.getProgramParameter(prog, gl.LINK_STATUS)) return;
	console.error('Program link failed:', gl.getProgramInfoLog(prog));
	for (const shader of gl.getAttachedShaders(prog)) {
		if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
			console.error('Shader compile failed:', gl.getShaderInfoLog(shader));
		}
	}
}

// Fonte do fragment shader -> programa. Compilar todos de uma vez no inicio evita a travada
// de centenas de ms na primeira troca para cada filtro.
const programs = new Map();
function precompilePrograms() {
	gl.getExtension('KHR_parallel_shader_compile');
	for (const source of new Set(Object.values(filters))) {
		programs.set(source, createProgram(gl, vsSource, source));
	}
}

function bindQuad(prog) {
	const positionLocation = gl.getAttribLocation(prog, "a_position");
	const texCoordLocation = gl.getAttribLocation(prog, "a_texCoord");

	gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
	gl.enableVertexAttribArray(positionLocation);
	gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, 0, 0);

	gl.bindBuffer(gl.ARRAY_BUFFER, texCoordBuffer);
	gl.enableVertexAttribArray(texCoordLocation);
	gl.vertexAttribPointer(texCoordLocation, 2, gl.FLOAT, false, 0, 0);
}

// Ativa o programa (ja compilado) do filtro selecionado e reenvia os uniforms
function recompileProgram() {
	if (!gl) return;

	program = programs.get(filters[filter.value]);
	checkProgram(program);
	gl.useProgram(program);
	bindQuad(program);
	timeLocation = gl.getUniformLocation(program, "u_time");

	// Full-res usa o tamanho real do video (720p do console chega como 1280x720, nao 1920x1080)
	const fullRes = isFullRes(filter.value);
	const vw = video.videoWidth || 1920, vh = video.videoHeight || 1080;
	gl.uniform2f(gl.getUniformLocation(program, "u_textureSize"), fullRes ? vw : 640.0, fullRes ? vh : 360.0);
	gl.uniform2f(gl.getUniformLocation(program, "u_resolution"), canvas.width, canvas.height);

	updatePositionsForAspectRatio();
}

async function requestPermissionsAndListDevices() {
	try {
		const tempStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
		await listDevices();
		tempStream.getTracks().forEach(t => t.stop());
	} catch (err) {
		alert("Permission denied or error accessing media: " + err.message);
		console.error(err);
	}
}

async function listDevices() {
	const devices = await navigator.mediaDevices.enumerateDevices();
	cameraSelect.innerHTML = '';
	micSelect.innerHTML = '';

	devices.forEach(device => {
		const option = document.createElement('option');
		option.value = device.deviceId;
		option.text = device.label || `${device.kind}`;
		if (device.kind === 'videoinput') {
			cameraSelect.appendChild(option);
		} else if (device.kind === 'audioinput') {
			micSelect.appendChild(option);
		}
	});
}

// ── Audio ────────────────────────────────────────────────────────────────────
// Web Audio em vez de <audio>: o elemento guarda ~40 ms a mais de buffer, e esse atraso pode
// variar durante o uso. O Chrome nao sincroniza audio e video de captura local, entao o ajuste
// fino e manual, pelo slider de atraso.
let audioCtx;
let micNode;
let audioDelayNode;
let audioGainNode;

function connectAudio(stream) {
	if (micNode) micNode.disconnect();
	micNode = undefined;
	if (!stream) return;

	if (!audioCtx) {
		audioCtx = new AudioContext({ latencyHint: 'interactive' });
		audioDelayNode = audioCtx.createDelay(1);
		audioGainNode = audioCtx.createGain();
		audioDelayNode.delayTime.value = audioDelaySlider.value / 1000;
		audioGainNode.gain.value = parseFloat(volumeSlider.value);
		audioDelayNode.connect(audioGainNode).connect(audioCtx.destination);
	}
	micNode = audioCtx.createMediaStreamSource(stream);
	micNode.connect(audioDelayNode);
	audioCtx.resume();
}

async function startStream() {
	const videoSource = cameraSelect.value;
	const audioSource = micSelect.value;
	const ratio = aspect.value;

	container.classList.add(ratio);
	container.classList.add(filter.value);

	const videoConstraints = {
		deviceId: videoSource ? { exact: videoSource } : undefined,
		frameRate: { ideal: 60, max: 60 },
		width: { ideal: 1920 },
		height: { ideal: 1080 }
	};

	const audioConstraints = {
		deviceId: audioSource ? { exact: audioSource } : undefined,
		autoGainControl: false,
		echoCancellation: false,
		googAutoGainControl: false,
		noiseSuppression: false
	};

	try {
		if (videoStream) videoStream.getTracks().forEach(t => t.stop());
		if (audioStream) audioStream.getTracks().forEach(t => t.stop());
		audioStream = undefined;

		if (sourceSelect.value === 'screen') {
			videoStream = await navigator.mediaDevices.getDisplayMedia({
				video: { frameRate: { ideal: 60, max: 60 } },
				audio: false
			});
		} else {
			videoStream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints });
			audioStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
		}

		video.srcObject = videoStream;
		connectAudio(audioStream);

		video.onloadedmetadata = () => {
			video.play();
			menu.style.display = 'none';
			sidebar.style.display = 'block';
			sidebarToggle.style.display = 'block';
			fullscreenBtn.style.display = 'block';
			streamActive = true;
			hideTimerId = setTimeout(hideUI, 3000);
			initWebGL();
			startRenderLoop();
		};
	} catch (err) {
		alert("Error starting media: " + err.message);
		console.error(err);
	}
}

function initWebGL() {
	if (gl) {
		recompileProgram(); // novo stream no mesmo contexto: so atualiza o tamanho do video
		return;
	}

	// Um quad de tela cheia nao tem borda pra suavizar nem usa profundidade: sem MSAA 4x e sem depth
	gl = canvas.getContext('webgl', {
		alpha: false,
		antialias: false,
		depth: false,
		powerPreference: 'high-performance'
	});
	if (!gl) {
		alert('WebGL not supported');
		return;
	}

	precompilePrograms();

	positionBuffer = gl.createBuffer();
	gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
	setPositionFullScreen();

	texCoordBuffer = gl.createBuffer();
	gl.bindBuffer(gl.ARRAY_BUFFER, texCoordBuffer);
	gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
		0, 0,
		1, 0,
		0, 1,
		0, 1,
		1, 0,
		1, 1,
	]), gl.STATIC_DRAW);

	texture = gl.createTexture();
	gl.bindTexture(gl.TEXTURE_2D, texture);

	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

	window.addEventListener('resize', () => {
		updatePositionsForAspectRatio();
	});

	recompileProgram();
}

function setPositionFullScreen() {
	const fullScreenCoords = new Float32Array([
		-1, 1,
		1, 1,
		-1, -1,
		-1, -1,
		1, 1,
		1, -1,
	]);
	gl.bufferData(gl.ARRAY_BUFFER, fullScreenCoords, gl.STATIC_DRAW);
}

function updatePositionsForAspectRatio() {
	if (!gl) return;

	// Atualizar os buffers de posição e coordenadas de textura
	// para cobrir todo o canvas
	const positions = new Float32Array([
		-1, 1,
		1, 1,
		-1, -1,
		-1, -1,
		1, 1,
		1, -1,
	]);
	gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
	gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);
}

const offCanvas = document.createElement('canvas');
offCanvas.width = 854;
offCanvas.height = 480;
const offCtx = offCanvas.getContext('2d');
offCtx.imageSmoothingEnabled = false;

function resizeCanvasForFilter() {
	if (isFullRes(filter.value)) {
		canvas.width = 1920;
		canvas.height = 1080;
	} else {
		canvas.width = 2562;
		canvas.height = 1440;
	}
}

function drawFrame() {
	if (!gl || video.readyState < 2) return; // HAVE_CURRENT_DATA

	gl.viewport(0, 0, canvas.width, canvas.height);
	gl.bindTexture(gl.TEXTURE_2D, texture);

	let source = video;
	if (!isFullRes(filter.value)) {
		offCtx.drawImage(
			video,                                      // vídeo fonte
			0, 0, video.videoWidth, video.videoHeight,  // área completa do vídeo (1080p ou 720p)
			0, 0, 854, 480                              // área do canvas a desenhar (com escala)
		);
		source = offCanvas;
	}
	gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);

	// Sorteado, nao o relogio: a 60 fps o shader somaria o mesmo deslocamento a cada frame,
	// e o grao deslizaria na diagonal em vez de cintilar
	if (timeLocation) gl.uniform1f(timeLocation, Math.random() * 64);

	gl.clearColor(0, 0, 0, 1);
	gl.clear(gl.COLOR_BUFFER_BIT);
	gl.drawArrays(gl.TRIANGLES, 0, 6);
}

let renderLoopStarted = false;

function startRenderLoop() {
	resizeCanvasForFilter();
	if (renderLoopStarted) return; // o callback segue o <video>, mesmo se o stream trocar
	renderLoopStarted = true;

	let frameCount = 0;
	let lastFpsTime = 0;

	// Um desenho por frame de video. Com requestAnimationFrame, um monitor de 120 Hz reenviava
	// cada frame de 60 fps duas vezes, e o FPS mostrado era o do monitor, nao o do video.
	function onVideoFrame(now) {
		video.requestVideoFrameCallback(onVideoFrame);
		drawFrame();

		frameCount++;
		if (lastFpsTime === 0) {
			lastFpsTime = now;
			frameCount = 0;
		} else if (now - lastFpsTime >= 1000) {
			const fps = Math.round(frameCount * 1000 / (now - lastFpsTime));
			fpsDiv.textContent = `FPS: ${fps}`;
			if (!fpsReceived) {
				fpsReceived = true;
				if (uiVisible) fpsDiv.style.display = 'block';
			}
			frameCount = 0;
			lastFpsTime = now;
		}
	}

	video.requestVideoFrameCallback(onVideoFrame);
}

sourceSelect.addEventListener('change', () => {
	const isScreen = sourceSelect.value === 'screen';
	cameraRow.style.display = isScreen ? 'none' : 'block';
	micRow.style.display = isScreen ? 'none' : 'block';
});

startBtn.onclick = async () => {
	startBtn.disabled = true; // clique duplo abriria a captura duas vezes
	try {
		await startStream();
	} finally {
		startBtn.disabled = false;
	}
};

sidebarToggle.addEventListener('click', () => {
	sidebar.style.display = sidebar.style.display === 'none' ? 'block' : 'none';
});

filter.addEventListener('change', () => {
	['original', 'revive', 'reviveaa', 'downscale', 'crt', 'crtgrainy', 'blurrycrt', 'blurrygrainycrt', 'sharpen', 'grainy'].forEach(c => container.classList.remove(c));
	container.classList.add(filter.value);
	resizeCanvasForFilter();
	recompileProgram();
	drawFrame(); // redimensionar limpa o canvas; com a imagem parada nao viria outro frame
});

aspect.addEventListener('change', () => {
	['fullhd', 'snesanalogue', 'n64retroscaler2x', 'ps1retroscaler2x', 'ps2retroscaler2x'].forEach(c => container.classList.remove(c));
	container.classList.add(aspect.value);
});

// Rampa curta nos dois: mudar o valor de uma vez gera estalo
volumeSlider.addEventListener('input', () => {
	if (audioGainNode) audioGainNode.gain.setTargetAtTime(parseFloat(volumeSlider.value), audioCtx.currentTime, 0.015);
});

const AUDIO_DELAY_KEY = 'trinitron.audioDelay';
audioDelaySlider.value = localStorage.getItem(AUDIO_DELAY_KEY) || '0';
audioDelayVal.textContent = audioDelaySlider.value;
audioDelaySlider.addEventListener('input', () => {
	audioDelayVal.textContent = audioDelaySlider.value;
	localStorage.setItem(AUDIO_DELAY_KEY, audioDelaySlider.value);
	if (audioDelayNode) audioDelayNode.delayTime.setTargetAtTime(audioDelaySlider.value / 1000, audioCtx.currentTime, 0.05);
});

// Initialize: Load shaders first, then request permissions
loadAllShaders().then(() => {
	requestPermissionsAndListDevices();
});
