import { useState, useEffect, useRef } from 'react';

export default function App() {
  const workerRef = useRef<Worker | null>(null);
  const [status, setStatus] = useState('Idle');
  const [logs, setLogs] = useState<string[]>([]);

  useEffect(() => {
    // 워커 초기화 (메인 UI 스레드와 분리된 비동기 백그라운드 연산)
    workerRef.current = new Worker(new URL('./botWorker.ts', import.meta.url), { type: 'module' });
    
    workerRef.current.onmessage = (e) => {
      const { type, status: newStatus, error, message } = e.data;
      if (type === 'STATUS') {
        setStatus(newStatus);
        setLogs(prev => [...prev, `[STATUS] ${newStatus}`]);
      } else if (type === 'ERROR') {
        setLogs(prev => [...prev, `[ERROR] ${error}`]);
      } else if (type === 'LOG') {
        setLogs(prev => [...prev, `[LOG] ${message}`]);
      } else if (type === 'TICK') {
        // UI 스레드 부하를 주지 않도록 틱 단위 업데이트는 생략하거나 최소화
      }
    };

    return () => {
      workerRef.current?.terminate();
    };
  }, []);

  const handleStart = () => {
    workerRef.current?.postMessage({ 
      type: 'START_BOT', 
      payload: { targetUrl: 'wss://eu1.arras.io/', config: { headless: true } } 
    });
  };

  const handleStop = () => {
    workerRef.current?.postMessage({ type: 'STOP_BOT' });
  };

  return (
    <div className="min-h-screen bg-gray-900 text-white p-8 font-sans">
      <div className="max-w-3xl mx-auto">
        <h1 className="text-3xl font-semibold mb-2 tracking-tight text-gray-100">Lightweight Bot Manager</h1>
        <p className="text-sm text-gray-400 mb-8 leading-relaxed">
          WASM 없이 순수 JS와 Web Workers를 활용하여 설계된 비동기 백그라운드 컨트롤러입니다.
          <br/>메인 UI 스레드의 렌더링 부하를 원천 차단합니다.
        </p>
        
        <div className="bg-gray-800 p-6 rounded-xl shadow-xl border border-gray-700/50">
          <div className="flex items-center justify-between mb-6 pb-6 border-b border-gray-700/50">
            <div>
              <span className="text-xs uppercase tracking-wider text-gray-500 block mb-1 font-semibold">Worker Status</span>
              <div className="flex items-center gap-2">
                <div className={`w-2.5 h-2.5 rounded-full ${status === 'Connected' ? 'bg-green-500 shadow-[0_0_8px_rgba(34,197,94,0.5)]' : status === 'Connecting...' ? 'bg-yellow-500 animate-pulse' : 'bg-gray-500'}`} />
                <span className="font-mono text-lg text-gray-200">
                  {status}
                </span>
              </div>
            </div>
            <div className="space-x-3">
              <button 
                onClick={handleStart}
                className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white text-sm rounded-lg font-medium transition-all shadow-lg shadow-indigo-900/20 active:scale-95"
              >
                Spawn Worker
              </button>
              <button 
                onClick={handleStop}
                className="px-5 py-2.5 bg-rose-600 hover:bg-rose-500 text-white text-sm rounded-lg font-medium transition-all shadow-lg shadow-rose-900/20 active:scale-95"
              >
                Terminate
              </button>
            </div>
          </div>

          <div className="bg-gray-950 rounded-lg border border-gray-800/80 p-5 h-72 overflow-y-auto font-mono text-sm shadow-inner">
            {logs.length === 0 ? (
              <span className="text-gray-600 flex items-center justify-center h-full">Waiting for worker initialization...</span>
            ) : (
              <div className="space-y-1.5 flex flex-col justify-end min-h-full">
                {logs.map((log, i) => (
                  <div key={i} className={`
                    ${log.includes('[ERROR]') ? 'text-rose-400' : 
                      log.includes('[STATUS]') ? 'text-indigo-300' : 'text-gray-400'}
                  `}>
                    <span className="text-gray-600 mr-2">{new Date().toLocaleTimeString('en-US', {hour12: false, hour: "numeric", minute: "numeric", second: "numeric"})}</span>
                    {log}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
