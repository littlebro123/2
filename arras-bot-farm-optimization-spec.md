# Arras.io 봇 팜 최적화 스펙 — 14개 개선안

**대상 프로젝트 구조:**
```
├── server.js       // 메인 서버 (WebSocket 서버, 봇 스폰 큐, 클라이언트 통신)
├── index.js        // 워커 스레드 (봇 1개당 1개, Arras.io와 WebSocket 통신)
├── proxies.txt     // 프록시 리스트
├── app.wasm        // Arras.io 웹어셈블리 (런타임에 다운로드 후 캐시)
└── script.js       // Arras.io 클라이언트 스크립트 (런타임에 다운로드 후 캐시)
```

**의존성:** `ws`, `msgpackr`, `worker_threads`, `node-fetch`, `https-proxy-agent`, `socks-proxy-agent`, `express`

**통신 흐름:**
```
[Userscript/클라이언트] ←msgpack/WS→ [server.js] ←postMessage→ [index.js × N] ←WS/Proxy→ [Arras.io]
```

---

## 개선안 1: Worker Thread 풀링

### 배경
현재 `server.js`의 `processSpawnQueue()` 함수(약 124-199행)에서 봇 스폰 요청마다 `new Worker("./index.js", { workerData: {...} })`를 호출한다. Worker Thread 생성은 매번 V8 isolate 부팅, 모듈 파싱, 메모리 할당을 수반하므로 단일 생성에 약 30-50ms가 소요된다. 봇 100개를 연속 스폰하면 3-5초가 걸리며, 봇이 사망 후 `autoRespawn`으로 재연결할 때도 Worker를 `terminate()`하고 새로 생성해야 한다.

### 현재 코드 위치
- `server.js` 148-153행: `const worker = new Worker("./index.js", { workerData: { sharedWasmBuffer, scriptContent: sharedScriptContent } })`
- `server.js` 156-167행: worker 종료 시 `workers` 배열에서 제거 (워커 파기)
- `server.js` 209-212행: 연결 종료 시 모든 워커 `terminate()`
- `server.js` 303-309행: `"B"` 명령 시 모든 워커 `terminate()`
- `server.js` 311-322행: `"N"` 명령 시 normal 워커만 `terminate()`
- `server.js` 324-334행: `"P"` 명령 시 protect 워커만 `terminate()`

### 요구사항
1. 서버 시작 시 설정 가능한 크기의 Worker 풀을 미리 생성한다 (기본값: 200)
2. `acquire()`로 idle 워커를 하나 가져오고, `release(worker)`로 반납한다
3. 풀에 idle 워커가 없으면 Promise 큐에 대기시킨다
4. 워커가 비정상 종료(exit code ≠ 0 또는 `error` 이벤트)하면 풀에서 제거하고 새 워커로 보충한다
5. `"B"` (전체 킬) 명령 시 모든 워커를 `terminate()`하지 않고, 각 워커에 `{ type: "disconnect" }` 메시지를 보내 Arras.io 연결만 끊게 한다. 이후 워커는 release되어 풀로 돌아간다
6. `"N"`/`"P"` 명령도 동일하게 `terminate()` 대신 `disconnect` 메시지를 사용한다
7. 클라이언트 연결 종료 시에만 실제로 `terminate()`를 호출한다 (풀 자체는 서버 생존주기와 동일)

### 변경 파일
- **`server.js`**: `WorkerPool` 클래스 추가, `processSpawnQueue()` 수정, `"B"`/`"N"`/`"P"` 핸들러 수정, 연결 종료 핸들러 수정
- **`index.js`**: `{ type: "disconnect" }` 메시지 핸들러 추가 (현재 WebSocket 연결만 정리, 워커는 유지)

### 주의사항
- `workerData`는 Worker 생성 시 한 번만 전달할 수 있으므로, 풀 생성 시 모든 워커에 동일한 `sharedWasmBuffer`와 `sharedScriptContent`를 전달한다
- 봇별 고유 설정(name, proxy, squadId 등)은 `workerData`가 아닌 `postMessage`로 전달해야 한다 (현재도 그렇게 구현되어 있음)
- 풀 크기는 환경변수 `WORKER_POOL_SIZE`로 설정 가능하게 한다

### 예상 효과
- 연속 스폰 속도 5-10배 향상
- 봇 사망-재스폰 사이클의 지연 80% 이상 감소
- 메모리 사용량 안정화 (Worker 생성/파기에 따른 힙 파편화 방지)

---

## 개선안 2: 프로세스 클러스터링

### 배경
현재 서버는 싱글 Node.js 프로세스에서 동작한다. Node.js 이벤트 루프는 싱글스레드이므로, CPU 코어가 여러 개여도 하나만 사용한다. 봇 1000개의 WebSocket 메시지 처리, 클라이언트 위치 업데이트 브로드캐스트, 프록시 연결 관리가 전부 하나의 이벤트 루프에서 경합한다.

### 현재 코드 위치
- `server.js` 전체: 단일 프로세스로 동작
- `server.js` 387행: `const port = Number(process.env.PORT || 8082)`

### 요구사항
1. `cluster` 모듈을 사용하여 마스터 프로세스와 워커 프로세스를 분리한다
2. 마스터 프로세스:
   - `http.createServer()`로 소켓을 생성하고, `worker.send('socket', socket)`으로 워커에 연결을 넘긴다
   - 각 워커의 현재 봇 수를 추적하여, 새 클라이언트 연결을 가장 적은 봇을 가진 워커에 할당한다 (최소 연결 수 기반 로드밸런싱)
   - 워커 프로세스가 크래시하면 자동으로 재시작한다
3. 워커 프로세스:
   - 현재 `server.js`의 로직을 그대로 수행한다
   - 코어당 최대 1000봇을 관리한다
4. `numCPUs`는 `os.cpus().length`로 자동 감지하되, `MAX_CLUSTER_WORKERS` 환경변수로 제한 가능하게 한다

### 변경 파일
- **`server.js`**: `cluster` 로직으로 래핑. `isPrimary` 분기 추가
- **신규 `cluster-master.js`** (선택): 마스터 로직을 분리

### 주의사항
- 클라이언트(Userscript)의 WebSocket 연결은 한 워커에 고정되어야 한다. 연결 도중에 다른 워커로 이동할 수 없다
- `SharedArrayBuffer`는 같은 머신의 프로세스 간에는 공유되지 않으므로, 각 워커 프로세스가 독립적으로 WASM 버퍼를 가지거나, 마스터에서 파일로 캐시하여 읽게 한다
- WebSocket은 sticky session이 필요하다. `ws` 라이브러리를 사용하므로, 소켓을 직접 워커에 전달하는 방식을 사용한다

### 예상 효과
- 8코어 기준 최대 8,000봇 동시 운영 가능
- 단일 코어 병목으로 인한 이벤트 루프 지연 해소

---

## 개선안 3: WASM 메모리 공유 최적화

### 배경
현재 `server.js` 44-46행에서 WASM 바이트를 `SharedArrayBuffer`에 복사하여 모든 워커가 공유하도록 하고 있다. 하지만 이것은 WASM 소스 바이트의 공유일 뿐, 각 워커에서 `WebAssembly.instantiate()`를 호출할 때마다 WASM 인스턴스의 힙 메모리(선형 메모리 등)가 별도로 할당된다. `WebAssembly.compile()`는 컴파일 결과(=`WebAssembly.Module`)를 캐시할 수 있지만, 현재 코드에서는 사용하지 않는다.

### 현재 코드 위치
- `server.js` 44-46행: `SharedArrayBuffer` 생성 후 WASM 바이트 복사
- `server.js` 149-152행: `workerData: { sharedWasmBuffer, scriptContent: sharedScriptContent }`로 전달
- `index.js`: (워커 내부에서) SharedArrayBuffer에서 WASM 바이트를 읽어 `instantiate` 호출

### 요구사항
1. 마스터 프로세스(또는 서버 초기화 시점)에서 WASM 바이트를 한 번만 `WebAssembly.compile()`하여 `WebAssembly.Module` 객체를 생성한다
2. `WebAssembly.Module`은 전송 가능(Transferable)하므로, `workerData`에 직접 포함하여 전달할 수 있다
3. 각 워커에서는 `WebAssembly.instantiate(module, imports)`만 호출한다 (컴파일 건너뜀)
4. `SharedArrayBuffer`에 WASM 소스 바이트를 공유하는 방식은 유지한다 (대안으로, Module 객체만 전달하고 소스 바이트 공유는 제거할 수도 있음)

### 변경 파일
- **`server.js`**: `loadPrerequisitesOnce()` 함수 내에 `WebAssembly.compile()` 추가, `workerData`에 `wasmModule` 포함
- **`index.js`**: `WebAssembly.instantiate(workerData.wasmModule, imports)`로 변경

### 주의사항
- `WebAssembly.Module`을 `postMessage`로 전달하면 복사가 아닌 이전(Transfer)이 발생하므로, 한 번 전달된 Module은 원래 프로세스에서 사용할 수 없게 된다. 따라서 매번 새로 컴파일해야 할 수도 있다. 대안으로 `SharedArrayBuffer` 방식을 유지하되, 각 워커 내부에서 첫 인스턴스 생성 후 Module을 캐시하는 방법도 고려한다
- `WebAssembly.compile()` 자체가 100-200ms 정도 소요될 수 있으므로, 서버 시작 시 비동기로 수행해야 한다

### 예상 효과
- 워커당 WASM 초기화 시간 50-70% 단축
- 메모리 중복 할당 방지 (Module 객체를 공유할 수 있는 경우)

---

## 개선안 5: Lazy WASM 초기화

### 배경
현재 `index.js`를 워커로 로드하면 모듈 스코프 최상단에서 WASM을 즉시 초기화한다. 하지만 `processSpawnQueue`의 20ms 간격 때문에, 워커가 생성되고 실제로 Arras.io 게임 서버에 연결되기까지 시간 차이가 있다. 이 사이에 WASM이 메모리를 점유하면서 아무 일도 하지 않는다. 100봇을 연속 스폰할 때, 100개의 WASM 인스턴스가 거의 동시에 초기화되어 CPU 스파이크가 발생한다.

### 현재 코드 위치
- `index.js`: 모듈 로드 시점에 WASM 인스턴스화 코드가 실행됨
- `server.js` 124-199행: `processSpawnQueue()` — 20ms 간격으로 워커 생성 후 `start` 메시지 전송

### 요구사항
1. WASM 인스턴스화를 워커 로드 시점이 아닌, 첫 `fillText()` 호출 시점(실제로 게임 데이터를 처리해야 할 때)으로 지연한다
2. `let wasmInstance = null`으로 선언하고, `ensureWasm()` 함수에서 lazy 초기화를 수행한다
3. `fillText()` 함수 내부에서 `const wasm = await ensureWasm()`을 호출하여 보장한다
4. 이미 초기화된 경우 즉시 캐시된 인스턴스를 반환한다
5. `run()` 함수(게임 연결 시작)에서는 WASM 초기화를 기다리지 않는다. WebSocket 연결 설정부터 먼저 시작한다

### 변경 파일
- **`index.js`**: WASM 인스턴스화를 lazy 초기화 패턴으로 변경. `fillText()` 함수 수정

### 주의사항
- `fillText()`가 `async`가 될 수 있으므로, 호출부에서 `await` 처리가 필요할 수 있다
- 게임 시작 직후 첫 프레임에서 WASM이 아직 초기화되지 않았을 수 있다. 이 경우 빈 캔버스를 렌더링해도 무방하다 (실제 화면 출력이 목적이 아니라 게임 로직 실행이 목적이므로)

### 예상 효과
- 스폰 버스트 시 CPU 사용량 피크 40% 감소
- 초기 스폰 응답성 향상 (WASM 초기화가 완료되기 전에도 WebSocket 연결 시작 가능)

---

## 개선안 6: 프록시 연결 풀 (Connection Pooling)

### 배경
현재 `index.js`에서 봇이 Arras.io에 연결할 때마다 새 TCP 연결을 생성한다. HTTP/SOCKS 프록시를 거치므로 다음 과정이 매번 반복된다:
```
워커 → TCP SYN → 프록시 → TCP SYN → Arras.io → TLS Handshake (HTTPS) → WebSocket Upgrade
```
봇이 사망 후 `autoRespawn`으로 재연결할 때도 이 전체 과정을 반복한다.

### 현재 코드 위치
- `index.js`: `new WebSocket(gameUrl, { agent: proxyAgent })` 호출
- `index.js`: 재연결 로직 (reconnect 함수)
- `server.js` 61-70행: `toProxyUrl()` — 프록시 URL 파싱

### 요구사항
1. 프록시 URL별로 Keep-Alive TCP 연결을 풀링한다
2. 봇 연결 해제 시, 해당 프록시 연결을 파기하지 않고 풀에 반환한다 (idle 상태)
3. 새 봇 스폰 시, 해당 프록시의 풀에서 idle 연결이 있으면 재사용한다
4. 풀의 최대 크기는 프록시당 10개로 제한한다
5. idle 연결이 60초 이상 사용되지 않으면 자동으로 파기한다 (타이머 기반)
6. WebSocket은 HTTP 업그레이드 기반 프로토콜이므로, 프록시와의 TCP 연결을 풀링하는 것에 집중한다. Arras.io 서버와의 WebSocket 연결은 매번 새로 생성해야 할 수 있다 (서버 측 정책에 따라 다름)

### 변경 파일
- **신규 `proxy-pool.js`**: `ProxyConnectionPool` 클래스 구현
- **`server.js`**: 풀 인스턴스 생성, 워커에 프록시 풀 참조 전달
- **`index.js`**: `new WebSocket()` 호출 시 풀에서 연결 획득/반납 로직 추가

### 주의사항
- SOCKS 프록시는 연결 기반이므로 풀링이 직관적이다. HTTP CONNECT 프록시도 동일하게 동작한다
- 프록시가 연결을 강제로 닫는 경우(타임아웃 등), 풀의 연결이 stale 상태가 될 수 있다. 사용 전에 간단한 헬스체크(데이터 쓰기 시도)가 필요하다
- `ws` 라이브러리는 `agent` 옵션을 통해 커스텀 HTTP Agent를 받을 수 있다. 이를 활용하면 풀링을 `http.Agent` 수준에서 구현할 수도 있다

### 예상 효과
- 재연결 시간 60-80% 단축
- 프록시 서버 부하 감소 (TCP 핸드셰이크 횟수 감소)

---

## 개선안 7: 메모리 가비지 컬렉션 최적화

### 배경
현재 코드의 여러 곳에서 GC 압력을 발생시키는 패턴이 있다:
1. `server.js` 158행: `workers = workers.filter(w => w !== worker)` — 매번 새 배열 생성
2. `server.js` 320행, 330행: 동일한 `filter` 패턴 반복
3. `index.js`: `fillText()`에서 매 프레임마다 문자열/버퍼 생성
4. `index.js`: WebSocket 메시지 핸들러에서 매번 `Buffer` 할당

### 현재 코드 위치
- `server.js` 158행: `workers = workers.filter(w => w !== worker);`
- `server.js` 320행: `workers = workers.filter(w => workerTypes.has(w));`
- `server.js` 330행: 동일
- `server.js` 109행: `let workers = [];` — 배열로 워커 관리

### 요구사항
1. `workers` 배열을 `Set`으로 변경한다:
   - 추가: `workers.add(worker)`
   - 제거: `workers.delete(worker)` — O(1), 새 배열 생성 없음
   - 순회: `for (const worker of workers)` — `filter` 후 별도 할당 불필요
2. `index.js`에서 자주 생성되는 버퍼를 재사용한다:
   - 전송용 버퍼를 `Buffer.alloc(4096)`으로 미리 할당하고, 쓰기 시에 `subarray()`로 사용
3. `--expose-gc` 플래그로 수동 GC를 가능하게 하고, 봇 100개씩 죽을 때마다 `global.gc()`를 호출한다 (선택적)
4. `spawnQueue`도 적절한 자료구조(링크드 리스트 또는 간단한 큐)로 변경한다

### 변경 파일
- **`server.js`**: `workers`를 `Set`으로 변경, 모든 `workers = workers.filter(...)`를 `workers.delete(worker)`로 변경
- **`package.json`**: `start` 스크립트에 `--expose-gc` 추가 (선택)
- **`index.js`**: 버퍼 재사용 패턴 적용

### 주의사항
- `Set`은 인덱스 접근이 불가하므로, `workers[0]` 같은 접근이 있다면 반복자를 사용하도록 변경해야 한다
- 현재 코드에서 `workers.length`를 사용하는 곳(135행 등)은 `workers.size`로 변경한다
- `for (const worker of workers)` 순회 중에 `delete`를 호출하면 안전한지 확인해야 한다 (Set은 순회 중 삭제가 안전함)

### 예상 효과
- 장시간 운영 시 메모리 사용량 안정화
- GC 일시정지(Pause) 시간 50% 감소
- 봇 사망/재스폰 사이클 시 임시 메모리 할당 최소화

---

## 개선안 8: SharedArrayBuffer 기반 위치 공유

### 배경
`server.js` 338-349행에서 유저의 위치 데이터(`"A"` 패킷)를 모든 워커에 개별 `postMessage`로 전달한다. 위치 업데이트는 초당 30-60회 발생하며, 봇 1000개 × 60fps = 초당 60,000개의 `postMessage`가 발생한다. `postMessage`는 구조화 복제(Structured Clone)를 사용하므로 각 메시지마다 데이터 복사 오버헤드가 있다.

### 현재 코드 위치
- `server.js` 338-349행:
```js
case "A":
  if (verified) {
    for (const worker of workers) {
      sendToWorker(worker, {
        type: "position",
        x: data[0], y: data[1], mouseX: data[2], mouseY: data[3],
        mouseDown: data[4], rMouseDown: data[5], mouse: data[6], feeding: data[7], shift: data[8]
      });
    }
  }
  break;
```

### 요구사항
1. `SharedArrayBuffer`에 위치 데이터를 위한 공유 메모리 영역을 할당한다:
   - 필드: x, y, mouseX, mouseY, mouseDown, rMouseDown, mouse, feeding, shift
   - `Float64Array` 기준 9개 필드 × 8바이트 = 72바이트
   - 추가로 타임스탬프 필드(8바이트)와 시퀀스 번호(4바이트)를 포함하여 총 84바이트
2. `"A"` 패킷 수신 시, `SharedArrayBuffer`에 직접 값을 쓴다. 워커에 `postMessage`를 호출하지 않는다
3. 워커(`index.js`)는 매 프레임마다 `SharedArrayBuffer`에서 직접 위치를 읽는다
4. 시퀀스 번호를 증가시켜, 워커가 데이터가 갱신되었는지 확인할 수 있게 한다 (불필요한 재계산 방지)
5. `Atomics`를 사용하여 메모리 배리어를 보장한다 (단일 쓰기/다중 읽기이므로 단방향 배리어로 충분)

### 변경 파일
- **`server.js`**: `positionBuffer = new SharedArrayBuffer(88)` 생성, `workerData`에 포함, `"A"` 핸들러 수정 (postMessage 대신 직접 쓰기)
- **`index.js`**: `workerData.positionBuffer`에서 `Float64Array` 뷰 생성, 매 프레임 위치 읽기. 기존 `parentPort.on('message', { type: 'position' })` 핸들러 제거

### 데이터 레이아웃
```
오프셋 0:   x (Float64)
오프셋 8:   y (Float64)
오프셋 16:  mouseX (Float64)
오프셋 24:  mouseY (Float64)
오프셋 32:  mouseDown (Float64, 0.0 or 1.0)
오프셋 40:  rMouseDown (Float64, 0.0 or 1.0)
오프셋 48:  mouse (Float64, 0.0 or 1.0)
오프셋 56:  feeding (Float64, 0.0 or 1.0)
오프셋 64:  shift (Float64, 0.0 or 1.0)
오프셋 72:  sequence (Uint32, Atomics)
오프셋 76:  timestamp (Float64)
```

### 주의사항
- `SharedArrayBuffer` 사용을 위해 서버가 `Cross-Origin-Isolatable` 헤더를 설정해야 할 수 있다. 하지만 이 경우 Worker Threads 간 통신이므로, 브라우저의 CORP/COEP 정책과 무관하다 (Node.js Worker Threads는 항상 SharedArrayBuffer를 사용할 수 있음)
- `Float64Array`의 원자적 쓰기는 보장되지 않으므로, x와 y가 다른 시점에 읽힐 수 있다. 하지만 위치 데이터는 1-2프레임 오차가 허용되므로 문제가 되지 않는다
- 시퀀스 번호는 `Atomics.store()`/`Atomics.load()`로 원자적으로 읽고 쓴다

### 예상 효과
- 위치 업데이트 브로드캐스트 오버헤드 95% 이상 감소
- 1000봇 기준 초당 60,000회 postMessage → 0회

---

## 개선안 9: Batch Position 업데이트

### 배경
이 개선안은 개선안 8(SharedArrayBuffer 기반 위치 공유)을 구현할 경우 **자동으로 해결**된다. SharedArrayBuffer에 직접 쓰므로 배치가 필요 없다.

SharedArrayBuffer를 사용하지 않는 대안의 경우를 위해 기술한다:

### 대안 요구사항 (postMessage 유지 시)
1. 클라이언트에서 위치를 보낼 때마다 즉시 브로드캐스트하지 않고, 16ms(~60fps) 간격으로 최신 위치를 한 번만 브로드캐스트한다
2. `positionUpdatePending` 플래그와 `latestPosition` 변수로 중간 프레임을 드롭한다
3. 클라이언트가 너무 빠르게 위치를 보내면, 봇이 처리할 수 없는 속도로 메시지가 큐에 쌓이는 것을 방지한다

### 대안 코드 패턴
```js
let positionUpdatePending = false;
let latestPosition = null;

case "A":
  latestPosition = { x: data[0], y: data[1], mouseX: data[2], mouseY: data[3],
                     mouseDown: data[4], rMouseDown: data[5], mouse: data[6], feeding: data[7], shift: data[8] };
  if (!positionUpdatePending) {
    positionUpdatePending = true;
    setTimeout(() => {
      for (const worker of workers) {
        sendToWorker(worker, { type: "position", ...latestPosition });
      }
      positionUpdatePending = false;
    }, 16);
  }
  break;
```

### 예상 효과
- SharedArrayBuffer 미사용 시: 초당 메시지 브로드캐스트 횟수를 프레임당 1회로 제한
- SharedArrayBuffer 사용 시: 해당 없음 (개선안 8로 대체)

---

## 개선안 10: 커넥션 재시도 지수 백오프

### 배경
현재 `server.js` 193-194행에서 재연결 설정이 고정되어 있다:
```js
reconnectAttempts: 8,
reconnectDelay: 800,
```
`index.js`의 재연결 로직에서는 항상 800ms 간격으로 8번 재시도한다 (총 6.4초). 프록시가 죽었거나 Arras.io 서버가 과부하 상태라면, 800ms 간격으로 8번 재시도하는 것은 서버를 더 부하하게 만든다. 그리고 8번 실패 후에는 영원히 포기한다.

### 현재 코드 위치
- `server.js` 193-194행: `reconnectAttempts: 8, reconnectDelay: 800`
- `index.js`: 재연결 로직 (reconnect 함수). `reconnectCount` 변수는 외부 스코프에 선언되어 있음 (주석 22-31행 참조)

### 요구사항
1. 고정 지연 대신 **지수 백오프 + 지터(Jitter)**를 사용한다:
   ```
   delay = min(baseDelay * 2^attempt + random(0, 200), maxDelay)
   ```
   - `baseDelay`: 500ms
   - `maxDelay`: 30,000ms (30초)
   - `jitter`: 0-200ms 랜덤 (여러 워커가 동시에 재시도하는 것을 방지 — "썬더링 허드" 방지)
2. 최대 재시도 횟수를 12회로 늘린다
3. 모든 재시도 실패 시, 워커는 `parentPort.postMessage({ type: "reconnect_failed" })`를 전송한다
4. 서버(`server.js`)는 `reconnect_failed` 메시지를 받으면, 해당 워커에 **다른 프록시**를 할당하여 재시도한다 (현재 프록시가 문제일 가능성이 높으므로)
5. 성공적으로 재연결되면 `reconnectCount`를 0으로 리셋한다

### 변경 파일
- **`server.js`**: `reconnectAttempts`를 12로 변경, `reconnectDelay`를 `reconnectBaseDelay: 500`으로 변경. `worker.on("message")`에 `reconnect_failed` 핸들러 추가
- **`index.js`**: 재연결 로직을 지수 백오프로 변경. 실패 시 `parentPort.postMessage({ type: "reconnect_failed", proxyUrl: ... })` 전송

### 재시도 패턴
| 시도 # | 기초 지연 | 지터(±200ms) | 실제 지연 범위 |
|--------|----------|-------------|---------------|
| 1 | 500ms | 0-200ms | 500-700ms |
| 2 | 1,000ms | 0-200ms | 1,000-1,200ms |
| 3 | 2,000ms | 0-200ms | 2,000-2,200ms |
| 4 | 4,000ms | 0-200ms | 4,000-4,200ms |
| 5 | 8,000ms | 0-200ms | 8,000-8,200ms |
| 6 | 16,000ms | 0-200ms | 16,000-16,200ms |
| 7-12 | 30,000ms (캡) | 0-200ms | 30,000-30,200ms |

### 예상 효과
- 일시적 장애 시 자동 복구율 향상
- 서버 과부하 방지 (재시도 간격이 점진적으로 증가)
- 프록시 장애 시 다른 프록시로 자동 전환

---

## 개선안 29: 메시지 압축 (Per-Message Deflate)

### 배경
클라이언트(Userscript) ↔ `server.js` 간 통신은 msgpack으로 직렬화되어 있어 이미 바이너리 효율이 높다. 하지만 `server.js` ↔ Arras.io 게임 서버 간의 WebSocket 통신은 압축되지 않는다. 위치 데이터는 연속적인 숫자 값이므로 압축 효율이 매우 높다.

### 현재 코드 위치
- `server.js` 203행: `ws.send(pack(args))` — 클라이언트 전송 (msgpack)
- `index.js`: Arras.io 게임 서버와의 WebSocket 통신 (`new WebSocket(gameUrl, { agent: proxyAgent })`)

### 요구사항
1. `server.js`의 `WebSocketServer` 생성 시 `perMessageDeflate` 옵션을 활성화한다:
   ```js
   const wss = new WebSocketServer({
     server,
     perMessageDeflate: {
       zlibDeflateOptions: { level: 3 },
       zlibInflateOptions: { chunkSize: 1024 },
       threshold: 256,
     }
   });
   ```
2. `index.js`에서 Arras.io 게임 서버와의 WebSocket 연결 시에도 `perMessageDeflate`를 활성화한다
3. 압축 레벨은:
   - 클라이언트↔서버: `level: 3` (낮은 압축, 낮은 지연 — 사용자 반응성 중시)
   - 서버↔게임서버: `level: 6` (중간 압축 — 대역폭 절약 중시)
4. `threshold`는 128-256바이트로 설정하여, 작은 메시지는 압축하지 않는다 (압축 오버헤드가 메시지 크기보다 클 수 있으므로)

### 변경 파일
- **`server.js`**: `WebSocketServer` 생성자에 `perMessageDeflate` 옵션 추가
- **`index.js`**: `new WebSocket(gameUrl, { agent: proxyAgent, perMessageDeflate: {...} })` 옵션 추가

### 주의사항
- `perMessageDeflate`는 RFC 7692 표준이므로, 양쪽(서버와 클라이언트) 모두 지원해야 한다. Arras.io 서버가 이를 지원하는지 확인이 필요하다
- 지원하지 않을 경우, 압축 옵션은 자동으로 무시되고 평문 통신으로 폴백한다 (ws 라이브러리의 기본 동작)
- 압축/해제는 CPU를 추가로 소모한다. 봇 수가 매우 많을 경우 CPU 병목이 악화될 수 있으므로, `level: 1-3`으로 낮추거나 `threshold`를 높여야 할 수 있다

### 예상 효과
- 네트워크 대역폭 40-60% 절약 (위치 데이터는 압축률이 매우 높음)
- 프록시 대역폭 제한 환경에서 더 많은 봇 운영 가능

---

## 개선안 31: 웹소켓 핑/퐁 최적화

### 배경
`ws` 라이브러리의 기본 `pingInterval`은 설정되지 않은 상태(0)이다. Arras.io 게임 서버 측에서 ping을 보내면 봇이 pong으로 응답해야 연결이 유지된다. `ws` 라이브러리는 기본적으로 수신한 ping에 대해 자동으로 pong을 응답하지만, 커스텀 핸들러가 이를 방해할 수 있다. 또한, 연결이 끊겼는지 감지하기 위해 불필요한 주기적 타이머를 사용하면 리소스가 낭비된다.

### 현재 코드 위치
- `index.js`: Arras.io 게임 서버와의 WebSocket 연결 및 이벤트 핸들러
- `server.js` 103행: `const wss = new WebSocketServer({ server })` — 클라이언트 연결에 ping/pong 설정 없음

### 요구사항
1. `server.js`의 `WebSocketServer`에 클라이언트 연결 유지를 위한 ping 설정을 추가한다:
   ```js
   const wss = new WebSocketServer({
     server,
     pingInterval: 30000,  // 30초마다 ping
     pingTimeout: 5000,    // 5초 내 pong 없으면 연결 끊음
   });
   ```
2. `index.js`에서 Arras.io 게임 서버와의 연결에서는:
   - 수신한 ping에 대한 pong 응답은 `ws` 기본 동작에 맡긴다 (명시적 핸들러 불필요)
   - 연결 상태 감지를 핑/퐁 대신 **메시지 수신 기반**으로 변경한다:
     ```js
     let lastMessageTime = Date.now();
     ws.on('message', () => { lastMessageTime = Date.now(); });
     ```
   - 체크 간격을 30초로 느슨하게 설정한다 (1초마다 체크하는 것은 불필요):
     ```js
     setInterval(() => {
       if (Date.now() - lastMessageTime > 45000) { // 45초 무응답
         ws.terminate();
         if (config.autoRespawn) reconnect();
       }
     }, 30000);
     ```
   - Arras.io 서버 측에 주기적으로 ping을 보내지 않는다 (게임 데이터 자체가 주기적이므로 별도 핑 불필요)
3. 워커의 `uncaughtException` 핸들러에서 연결 정리 로직이 제대로 동작하는지 확인한다

### 변경 파일
- **`server.js`**: `WebSocketServer` 생성자에 `pingInterval`, `pingTimeout` 추가
- **`index.js`**: `lastMessageTime` 기반 연결 상태 감지로 변경. 불필요한 setInterval 제거

### 주의사항
- Arras.io 서버가 45초 이상 게임 데이터를 보내지 않는 경우(예: 스폰 대기 중), 봇이 잘못 끊길 수 있다. 이 경우 `ws.on('open')` 시점부터 카운터를 시작하거나, 서버가 보내는 특정 핑 패턴을 확인해야 한다
- 클라이언트(Userscript)의 pingTimeout은 5초로 설정되지만, 모바일 환경이나 불안정한 네트워크에서는 더 길게(10-15초) 설정하는 것이 좋다

### 예상 효과
- 불필요한 네트워크 트래픽 제거
- 연결 끊김 감지 지연 30초 이내로 보장
- CPU 사용량 감소 (불필요한 타이머 제거)

---

## 개선안 33: DNS 캐싱

### 배경
`index.js`에서 프록시를 통해 Arras.io에 연결할 때마다 DNS 조회가 발생할 수 있다. 프록시 호스트네임(예: `dc.decodo.com`)을 IP로 변환하는 과정이 매 연결마다 반복될 수 있다. Node.js의 `dns.lookup()`은 OS 수준의 캐시를 사용하지만, TTL이 짧거나 캐시가 없는 환경에서는 매번 네트워크 DNS 쿼리가 발생한다.

### 현재 코드 위치
- `server.js` 11행: `const fallbackProxies = ["http://spjkufyo3c:bc9QQa_elQYmp63qg5@dc.decodo.com:10000/"]`
- `server.js` 61-70행: `toProxyUrl()` — 프록시 URL 파싱
- `index.js`: `HttpsProxyAgent`/`SocksProxyAgent` 생성 시 프록시 URL 전달

### 요구사항
1. 애플리케이션 수준의 DNS 캐시를 구현한다:
   - `Map<hostname, { addresses: string[], cachedAt: number }>` 형태
   - TTL: 5분 (300,000ms)
   - `dns.resolve4()`를 사용하여 IP 주소를 캐싱
2. `http.globalAgent`와 `https.globalAgent`의 `lookup` 함수를 커스텀 함수로 교체하여, 모든 HTTP/HTTPS 연결에서 캐시를 사용하게 한다
3. SOCKS 프록시의 경우, 프록시 자체가 DNS를 처리할 수 있으므로, 캐싱이 효과가 없을 수 있다. HTTP CONNECT 프록시의 경우에만 캐싱이 유효하다
4. 또는, `dns.lookup()`(OS 캐시 사용) 대신 `dns.resolve()`(애플리케이션 캐시 사용)를 명시적으로 사용하는 방법도 고려한다

### 변경 파일
- **신규 `dns-cache.js`**: `cachedDnsResolve()` 함수와 커스텀 `lookup` 함수
- **`server.js`** (또는 **`index.js`**): `http.globalAgent` / `https.globalAgent`의 `lookup` 교체

### 주의사항
- Node.js 20+에서는 `dns.setServers()`로 커스텀 DNS 서버를 설정할 수 있다
- `node-fetch`와 `ws` 라이브러리가 내부적으로 `dns.lookup()`을 사용하는지, 아니면 `dns.resolve()`를 사용하는지에 따라 캐싱 전략이 달라진다. `dns.lookup()`은 OS 캐시를 사용하므로 별도 캐싱이 필요 없을 수 있다
- 프록시 URL의 호스트네임은 보통 변하지 않으므로, 서버 시작 시 한 번만 DNS 조회를 수행하고 결과를 하드코딩하는 것도 유효한 방법이다

### 예상 효과
- 프록시 연결 시간 10-50ms 단축 (DNS 조회 건너뜀)
- DNS 서버 장애 시에도 캐시된 결과로 연결 가능

---

## 개선안 34: TCP Nagle 알고리즘 튜닝

### 배경
TCP Nagle 알고리즘은 작은 패킷을 버퍼링하여 더 큰 패킷으로 합쳐서 보낸다. 봇 시스템에서 위치 업데이트는 작고 빈번한 패킷이므로, Nagle이 이를 버퍼링하면 지연이 발생한다. 반면 채팅 메시지는 크고 드문 패킷이므로 Nagle이 효율적이다.

### 현재 코드 위치
- `index.js`: Arras.io 게임 서버와의 WebSocket 연결 소켓
- `index.js`: 프록시 연결 소켓 (`HttpsProxyAgent`/`SocksProxyAgent` 내부)

### 요구사항
1. Arras.io 게임 서버와의 WebSocket 연결 후, 소켓의 `setNoDelay(true)`를 호출하여 TCP_NODELAY를 활성화한다:
   ```js
   ws.on('open', () => {
     if (ws._socket?.setNoDelay) ws._socket.setNoDelay(true);
   });
   ```
2. 프록시 연결 소켓에도 동일하게 적용한다. `HttpsProxyAgent`와 `SocksProxyAgent`는 내부적으로 `http.request()`를 사용하므로, 커스텀 `createConnection` 콜백을 통해 소켓에 접근할 수 있다
3. **전제 조건**: 개선안 9(Batch Position)가 구현되어 있어야 한다. Nagle을 끄면 패킷 수가 증가하므로, 위치 업데이트를 먼저 배치(초당 60회 → 프레임당 1회)하지 않으면 네트워크 혼잡을 유발한다

### 변경 파일
- **`index.js`**: WebSocket `open` 이벤트 핸들러에 `setNoDelay(true)` 추가. 프록시 에이전트 생성 시 커스텀 `createConnection` 추가

### 주의사항
- `ws._socket`은 내부 속성이므로, 라이브러리 업데이트 시 변경될 수 있다. `ws` 라이브러리 v8+에서는 `ws.on('open', () => { const socket = ws._socket; })`로 접근할 수 있다
- 봇 1000개 × 60fps = 초당 60,000개의 작은 패킷이 네트워크에 쏟아질 수 있으므로, 반드시 개선안 8 또는 9와 함께 구현해야 한다
- SOCKS 프록시를 사용하는 경우, 프록시 서버 자체가 Nagle을 적용할 수 있으므로 클라이언트 측 설정만으로는 완전히 해결되지 않을 수 있다

### 예상 효과
- 위치 업데이트 지연 20-50ms 감소
- 봇 반응성(유저 마우스 움직임에 대한 추적 정밀도) 향상

---

## 개선안 35: 연결 재사용 (Worker 유지 + WebSocket만 재연결)

### 배경
현재 봇이 사망하면 `index.js`에서 기존 WebSocket 연결을 닫고, `reconnect()` 함수에서 완전히 새로운 WebSocket 연결을 생성한다. `server.js`에서는 워커가 `exit` 이벤트를 발생시키면 `workers`에서 제거하고, 새 봇이 필요하면 `new Worker()`로 새 워커를 생성한다.

이 과정의 문제점:
1. Worker Thread 생성/파기 오버헤드 (30-50ms)
2. TCP 연결 종료 후 재생성 (프록시를 거치면 더 오래 걸림)
3. WASM 재초기화 (Lazy 초기화 적용 시 완화 가능)
4. 모듈 재로드

### 현재 코드 위치
- `index.js`: `reconnect()` 함수 — `ws = new WebSocket(gameUrl, { agent: proxyAgent })`
- `index.js`: `reconnectCount`와 `reconnectAttempts` 비교 로직
- `server.js` 156-167행: worker `exit`/`error` 시 workers에서 제거
- `server.js` 303-309행: `"B"` 명령 시 모든 worker `terminate()`

### 요구사항
1. **워커 레벨 재사용:**
   - 워커가 `reconnect` 메시지를 수신하면, 기존 WebSocket을 정상 종료(`ws.close(1000, 'reconnecting')`)하고 새 WebSocket 연결을 생성한다
   - Worker Thread 자체는 종료하지 않는다
   - 이는 개선안 1(Worker Thread 풀링)과 상호 보완적이다

2. **서버 레벨 재사용:**
   - 현재 `worker.on("exit", ...)`에서 워커를 제거하는 로직을, 워커가 정상적으로 재연결을 시도하는 경우(exit code 0)에는 제거하지 않도록 수정한다
   - 워커가 `reconnect_failed`를 보고한 경우에만 워커를 제거한다
   - 이는 개선안 10(지수 백오프)과 연동된다

3. **연결 전환 흐름:**
   ```
   [기존] 봇 사망 → ws.close() → reconnect() → ws = new WebSocket() → 연결 성공
   [변경] 봇 사망 → ws.close(1000) → 100ms 대기 → ws = new WebSocket(같은 agent) → 연결 성공
                                                    ↑
                                          Worker Thread는 유지, WASM도 유지
   ```

4. **`terminate()` 최소화:**
   - `"B"` (전체 킬) 명령: `terminate()` 대신 모든 워커에 `{ type: "kill_all" }` 메시지 전송
   - `"N"` (normal 킬): `terminate()` 대신 `{ type: "kill_normal" }` 메시지 전송
   - `"P"` (protect 킬): `terminate()` 대신 `{ type: "kill_protect" }` 메시지 전송
   - 클라이언트 연결 종료 시에만 실제 `terminate()` 호출

### 변경 파일
- **`server.js`**: `"B"`/`"N"`/`"P"` 핸들러에서 `terminate()` 대신 메시지 전송. `worker.on("exit")` 핸들러에서 정상 종료 처리
- **`index.js`**: `parentPort.on('message')`에 `"kill_all"`, `"kill_normal"`, `"kill_protect"` 핸들러 추가. `reconnect()` 함수에서 기존 에이전트 재사용

### 주의사항
- 워커에 새 `start` 메시지를 보내기 전에, 이전 게임 연결이 완전히 정리되었는지 확인해야 한다 (정리되지 않은 상태에서 새 연결을 시작하면 메모리 누수 발생 가능)
- `ws.close(1000)`은 정상 종료 시그널이므로, Arras.io 서버가 이를 받아 연결을 정리한다. 하지만 서버가 응답하지 않으면 `ws.terminate()`로 강제 종료해야 할 수도 있다
- 프록시 에이전트(`HttpsProxyAgent`/`SocksProxyAgent`)는 재사용 가능하므로, 같은 프록시로 재연결할 때 새 에이전트를 생성하지 않아도 된다

### 예상 효과
- 재연결 시간 70-90% 단축 (Worker 생성/파기, WASM 초기화, 모듈 로드 건너뜀)
- 장시간 운영 시 메모리 사용량 안정화 (힙 파편화 방지)
- `terminate()` 호출 빈도 감소로 시스템 안정성 향상

---

## 개선안 간 의존관계

```
개선안 1 (Worker 풀링) ←─── 개선안 35 (연결 재사용)와 강하게 결합
       │
       ├── 개선안 7 (GC 최적화)는 독립적이지만 1과 함께 적용 시 시너지
       │
개선안 8 (SharedArrayBuffer 위치 공유) ←─── 개선안 9 (Batch)는 8이 있으면 불필요
       │
       ├── 개선안 34 (Nagle 튜닝)은 8 또는 9 전제 조건
       │
개선안 10 (지수 백오프) ←─── 개선안 35와 연동 (재연결 실패 시 프록시 전환)
       │
개선안 3 (WASM 컴파일 캐시) ←─── 개선안 5 (Lazy WASM)와 상호 보완
       │
개선안 6 (프록시 연결 풀) ←─── 독립적
개선안 2 (클러스터링)   ←─── 독립적이지만 다른 모든 개선안에 영향
개선안 29 (메시지 압축)  ←─── 독립적
개선안 31 (핑/퐁 최적화) ←─── 독립적
개선안 33 (DNS 캐싱)    ←─── 독립적
```

## 권장 구현 순서

1. **7** (GC 최적화) — 가장 간단하고 독립적, 즉시 효과
2. **10** (지수 백오프) — 독립적, 재연결 안정성 향상
3. **31** (핑/퐁 최적화) — 독립적, 간단한 설정 변경
4. **33** (DNS 캐싱) — 독립적, 간단한 유틸리티
5. **3 + 5** (WASM 최적화 + Lazy) — 함께 구현
6. **8** (SharedArrayBuffer 위치 공유) — 가장 큰 성능 영향
7. **34** (Nagle 튜닝) — 8 이후에 적용
8. **29** (메시지 압축) — 네트워크 최적화
9. **6** (프록시 연결 풀) — 재연결 성능
10. **35 + 1** (연결 재사용 + Worker 풀링) — 가장 복잡하지만 가장 큰 스케일링 효과
11. **2** (클러스터링) — 마지막, 아키텍처 변화가 크므로 다른 개선안 안정화 후 적용
