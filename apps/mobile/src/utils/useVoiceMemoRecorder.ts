/**
 * Offline-first voice-memo audio recorder for Cure Mobile (`TearCaptureSheet`):
 * Requests runtime RECORD_AUDIO permission on Android native APK via `CureIntentBridge`,
 * records compact Opus/WebM or AAC/MP4 audio via `MediaRecorder`, and cleanly releases
 * microphone tracks on stop, cancel, or unmount.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { CureIntentBridge } from './cureIntentPlugin';
import { isNativeMobileRuntime } from './mobileHttp';

function pickSupportedAudioMime(): { mime: string; ext: string } {
  const candidates: Array<{ mime: string; ext: string }> = [
    { mime: 'audio/webm;codecs=opus', ext: 'webm' },
    { mime: 'audio/webm', ext: 'webm' },
    { mime: 'audio/mp4', ext: 'm4a' },
    { mime: 'audio/ogg;codecs=opus', ext: 'ogg' }
  ];
  if (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function') {
    for (const c of candidates) {
      if (MediaRecorder.isTypeSupported(c.mime)) return c;
    }
  }
  return { mime: 'audio/webm', ext: 'webm' };
}

export function formatVoiceDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export interface RecordedVoiceMemo {
  bytes: Uint8Array;
  filename: string;
  mime: string;
  durationSec: number;
}

export function useVoiceMemoRecorder() {
  const [recording, setRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const startTsRef = useRef<number>(0);

  const releaseResources = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      streamRef.current = null;
    }
    recorderRef.current = null;
    setRecording(false);
  }, []);

  useEffect(() => {
    return () => {
      releaseResources();
    };
  }, [releaseResources]);

  const startVoiceMemo = useCallback(async (): Promise<{ ok: boolean; error?: string }> => {
    if (recording) return { ok: true };
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      return { ok: false, error: '当前环境不支持音频录制，请使用键盘语音输入' };
    }

    if (isNativeMobileRuntime() && Capacitor.isPluginAvailable('CureIntentBridge')) {
      try {
        const perm = await CureIntentBridge.ensureMicrophonePermission();
        if (!perm.granted) {
          return { ok: false, error: '未授予麦克风权限，请在系统设置中开启' };
        }
      } catch {
        // proceed to getUserMedia prompt
      }
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const chosen = pickSupportedAudioMime();
      const rec = new MediaRecorder(stream, chosen.mime ? { mimeType: chosen.mime } : undefined);
      chunksRef.current = [];
      streamRef.current = stream;
      recorderRef.current = rec;
      startTsRef.current = Date.now();
      setElapsedSec(0);

      rec.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          chunksRef.current.push(ev.data);
        }
      };

      rec.start(250);
      setRecording(true);
      timerRef.current = window.setInterval(() => {
        setElapsedSec(Math.max(0, Math.floor((Date.now() - startTsRef.current) / 1000)));
      }, 500);
      return { ok: true };
    } catch {
      releaseResources();
      return { ok: false, error: '无法访问麦克风，请检查系统录音权限' };
    }
  }, [recording, releaseResources]);

  const stopAndCollectVoiceMemo = useCallback(async (): Promise<RecordedVoiceMemo | null> => {
    const rec = recorderRef.current;
    if (!rec) return null;
    const chosen = pickSupportedAudioMime();
    const durationSec = Math.max(1, Math.round((Date.now() - startTsRef.current) / 1000));

    const blob = await new Promise<Blob>((resolve) => {
      rec.onstop = () => {
        const effectiveMime = rec.mimeType || chosen.mime || 'audio/webm';
        resolve(new Blob(chunksRef.current, { type: effectiveMime }));
      };
      try {
        if (rec.state !== 'inactive') rec.stop();
        else resolve(new Blob(chunksRef.current, { type: chosen.mime }));
      } catch {
        resolve(new Blob(chunksRef.current, { type: chosen.mime }));
      }
    });

    const effectiveMime = (blob.type || chosen.mime || 'audio/webm').split(';')[0]!;
    const ext = effectiveMime.includes('mp4') ? 'm4a' : effectiveMime.includes('ogg') ? 'ogg' : 'webm';
    releaseResources();
    chunksRef.current = [];

    if (blob.size === 0) return null;
    const now = new Date();
    const stamp = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
    return {
      bytes: new Uint8Array(await blob.arrayBuffer()),
      filename: `语音速记-${stamp}.${ext}`,
      mime: effectiveMime,
      durationSec
    };
  }, [releaseResources]);

  const cancelVoiceMemo = useCallback(() => {
    const rec = recorderRef.current;
    chunksRef.current = [];
    try {
      if (rec && rec.state !== 'inactive') rec.stop();
    } catch {
      // ignore
    }
    releaseResources();
  }, [releaseResources]);

  return {
    recording,
    elapsedSec,
    startVoiceMemo,
    stopAndCollectVoiceMemo,
    cancelVoiceMemo
  };
}
