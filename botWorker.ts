// Web Worker for lightweight bot logic without WASM
// 메인 UI 스레드와 분리되어 백그라운드에서 비동기로 실행됩니다.

let ws: WebSocket | null = null;
let botInterval: any = null;

self.onmessage = (e: MessageEvent) => {
  const { type, payload } = e.data;

  if (type === 'START_BOT') {
    startBot(payload.targetUrl, payload.config);
  } else if (type === 'STOP_BOT') {
    stopBot();
  }
};

function startBot(url: string, config: any) {
  if (ws) {
    self.postMessage({ type: 'LOG', message: 'Bot is already running.' });
    return;
  }

  self.postMessage({ type: 'STATUS', status: 'Connecting...' });
  self.postMessage({ type: 'LOG', message: `Initializing lightweight WS connection to ${url} (No WASM)` });
  
  try {
    ws = new WebSocket(url);
    
    // WASM을 거치지 않으므로 바이너리 데이터를 직접 JS에서 처리
    ws.binaryType = 'arraybuffer';
    
    ws.onopen = () => {
      self.postMessage({ type: 'STATUS', status: 'Connected' });
      self.postMessage({ type: 'LOG', message: 'WebSocket Handshake successful.' });
      
      // 경량 백그라운드 연산 예시 (UI 스레드 부하 없음)
      let tickCount = 0;
      botInterval = setInterval(() => {
        tickCount++;
        
        // 여기에 경량화된 봇 이동/연산 로직을 작성합니다.
        // ArrayBuffer나 DataView를 사용하여 패킷을 파싱 및 생성
        
        // UI를 막지 않기 위해 틱은 가끔만 전달하거나 생략
        if (tickCount % 10 === 0) {
           self.postMessage({ type: 'LOG', message: `Background tick processed (${tickCount})` });
        }
      }, 100);
    };
    
    ws.onmessage = (event) => {
      // WASM 없이 버퍼 데이터를 순수 JS로 파싱
      const buffer = event.data;
      if (buffer instanceof ArrayBuffer) {
        // const view = new DataView(buffer);
        // 패킷 디코딩 및 대응 로직
      }
    };
    
    ws.onclose = () => {
      self.postMessage({ type: 'STATUS', status: 'Disconnected' });
      stopBot(false);
    };
    
    ws.onerror = (err) => {
      self.postMessage({ type: 'ERROR', error: 'WebSocket connection failed.' });
    };
  } catch (error: any) {
    self.postMessage({ type: 'ERROR', error: error.message });
  }
}

function stopBot(notify = true) {
  if (ws) {
    // 1000 코드로 정상 종료
    ws.close(1000, "Client stopped");
    ws = null;
  }
  if (botInterval) {
    clearInterval(botInterval);
    botInterval = null;
  }
  if (notify) {
    self.postMessage({ type: 'STATUS', status: 'Stopped' });
    self.postMessage({ type: 'LOG', message: 'Worker tasks terminated cleanly.' });
  }
}
