import React, { useState, useEffect, useRef } from 'react';
import { Motion } from '@capacitor/motion';
import { Capacitor } from '@capacitor/core';
import { ShieldAlert, Activity, X, Play } from 'lucide-react';

export default function AutoCrashDetector({ onCrashConfirmed, activeSosId }) {
  const [rideMode, setRideMode] = useState(() => localStorage.getItem('sos_ride_mode') === 'true');
  const [countdown, setCountdown] = useState(null);
  const [statusText, setStatusText] = useState('Off (Battery Saver)');
  const [lastGForce, setLastGForce] = useState(1.0);

  const countdownTimerRef = useRef(null);
  const sirenIntervalRef = useRef(null);
  const highImpactTimeRef = useRef(0);
  const stillnessCheckRef = useRef(null);
  const countdownActiveRef = useRef(false);

  useEffect(() => {
    countdownActiveRef.current = countdown !== null;
  }, [countdown]);

  const playSirenPulse = () => {
    try {
      if (navigator.vibrate) {
        navigator.vibrate([400, 150, 400]);
      }
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(920, ctx.currentTime);
      osc.frequency.linearRampToValueAtTime(1350, ctx.currentTime + 0.35);
      gain.gain.setValueAtTime(0.45, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.45);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.46);
    } catch (e) {}
  };

  const stopAllAlarms = () => {
    if (countdownTimerRef.current) {
      clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    if (sirenIntervalRef.current) {
      clearInterval(sirenIntervalRef.current);
      sirenIntervalRef.current = null;
    }
    if (stillnessCheckRef.current) {
      clearTimeout(stillnessCheckRef.current);
      stillnessCheckRef.current = null;
    }
    if (navigator.vibrate) navigator.vibrate(0);
  };

  const startCrashCountdown = (reason = 'Severe Impact Detected') => {
    if (countdownActiveRef.current || activeSosId) return;
    stopAllAlarms();

    setStatusText(reason);
    setCountdown(20);
    playSirenPulse();

    sirenIntervalRef.current = setInterval(() => {
      playSirenPulse();
    }, 1000);

    countdownTimerRef.current = setInterval(() => {
      setCountdown((prev) => {
        if (prev === null) return null;
        if (prev <= 1) {
          stopAllAlarms();
          setCountdown(null);
          setStatusText('Auto SOS Sent!');
          if (onCrashConfirmed) onCrashConfirmed();
          return null;
        }
        return prev - 1;
      });
    }, 1000);
  };

  const handleCancelCrash = () => {
    stopAllAlarms();
    if (Capacitor.isNativePlatform() && window.AndroidBridge?.cancelNativeCrash) {
      window.AndroidBridge.cancelNativeCrash();
    }
    setCountdown(null);
    setStatusText(rideMode ? 'Background & Lock-Screen Active' : 'Off (Battery Saver)');
  };

  // নেটিভ অ্যান্ড্রয়েড ব্যাকগ্রাউন্ড সার্ভিস থেকে ক্র্যাশ সিগন্যাল রিসিভ করা
  useEffect(() => {
    const handleNativeCrash = () => {
      startCrashCountdown('Background Crash Detected!');
    };
    window.addEventListener('native_crash_detected', handleNativeCrash);
    return () => window.removeEventListener('native_crash_detected', handleNativeCrash);
  }, [activeSosId]);

  // Ride Mode অন/অফ হলে নেটিভ সার্ভিসকে জানানো + ফোরগ্রাউন্ড সেন্সর চালানো
  useEffect(() => {
    localStorage.setItem('sos_ride_mode', String(rideMode));

    if (Capacitor.isNativePlatform() && window.AndroidBridge?.setRideMode) {
      window.AndroidBridge.setRideMode(rideMode);
    }

    if (!rideMode) {
      stopAllAlarms();
      setStatusText('Off (Battery Saver)');
      return;
    }

    let accelListener = null;
    setStatusText(Capacitor.isNativePlatform() ? 'Background & Lock-Screen Active' : 'Monitoring Sensors (Active)');

    const startMotionSensors = async () => {
      try {
        accelListener = await Motion.addListener('accel', (event) => {
          const acc = event.accelerationIncludingGravity || event.acceleration;
          if (!acc) return;

          const x = acc.x || 0;
          const y = acc.y || 0;
          const z = acc.z || 0;

          const totalG = Math.sqrt(x * x + y * y + z * z) / 9.81;
          setLastGForce(Number(totalG.toFixed(2)));

          const rot = event.rotationRate || {};
          const rotSpeed = Math.abs(rot.alpha || 0) + Math.abs(rot.beta || 0) + Math.abs(rot.gamma || 0);

          if (totalG >= 4.8 && (rotSpeed > 180 || totalG >= 5.5)) {
            const now = Date.now();
            if (now - highImpactTimeRef.current > 12000) {
              highImpactTimeRef.current = now;
              setStatusText('Impact Detected! Checking Stillness...');

              if (stillnessCheckRef.current) clearTimeout(stillnessCheckRef.current);
              stillnessCheckRef.current = setTimeout(() => {
                startCrashCountdown('Severe Crash Detected!');
              }, 3000);
            }
          }
        });
      } catch (err) {
        setStatusText('Sensor ready (Use Test on PC)');
      }
    };

    startMotionSensors();

    return () => {
      if (accelListener) accelListener.remove();
      stopAllAlarms();
    };
  }, [rideMode]);

  return (
    <>
      <div style={{
        marginBottom: '0.85rem',
        padding: '0.75rem 0.9rem',
        borderRadius: '18px',
        background: rideMode
          ? 'linear-gradient(145deg, rgba(209, 250, 229, 0.85), rgba(167, 243, 208, 0.78))'
          : 'rgba(255, 255, 255, 0.55)',
        border: rideMode ? '1.5px solid #10b981' : '1.5px solid rgba(255, 255, 255, 0.85)',
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '0.5rem'
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <Activity size={18} color={rideMode ? '#047857' : '#0052cc'} />
          <div>
            <div style={{ fontSize: '0.82rem', fontWeight: 800, color: '#062863' }}>
              Auto Crash Detection {rideMode ? '(ON)' : '(OFF)'}
            </div>
            <div style={{ fontSize: '0.7rem', fontWeight: 700, color: rideMode ? '#047857' : '#475569' }}>
              {statusText} {rideMode && Capacitor.isNativePlatform() ? `• ${lastGForce}G` : ''}
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', marginLeft: 'auto' }}>
          <button
            type="button"
            onClick={() => startCrashCountdown('Demo Crash Triggered')}
            style={{
              padding: '0.4rem 0.65rem',
              borderRadius: '10px',
              border: '1px solid #fda4af',
              background: '#fff1f2',
              color: '#be123c',
              fontSize: '0.72rem',
              fontWeight: 800,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '3px',
              cursor: 'pointer'
            }}
          >
            <Play size={11} /> Test
          </button>

          <button
            type="button"
            onClick={() => setRideMode((prev) => !prev)}
            style={{
              padding: '0.42rem 0.8rem',
              borderRadius: '10px',
              border: 'none',
              background: rideMode
                ? 'linear-gradient(135deg, #059669, #047857)'
                : 'linear-gradient(135deg, #0088ff, #0052cc)',
              color: '#ffffff',
              fontSize: '0.74rem',
              fontWeight: 800,
              cursor: 'pointer'
            }}
          >
            {rideMode ? 'Turn OFF' : 'Ride Mode'}
          </button>
        </div>
      </div>

      {countdown !== null && (
        <div style={{
          position: 'fixed',
          inset: 0,
          backgroundColor: 'rgba(159, 18, 57, 0.92)',
          backdropFilter: 'blur(10px)',
          zIndex: 4000,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '1.2rem'
        }}>
          <div style={{
            width: '100%',
            maxWidth: '380px',
            background: '#ffffff',
            borderRadius: '28px',
            padding: '1.8rem 1.4rem',
            textAlign: 'center',
            boxShadow: '0 24px 60px rgba(0,0,0,0.45)',
            border: '3px solid #fda4af'
          }}>
            <div style={{
              width: '68px', height: '68px', margin: '0 auto 0.9rem',
              borderRadius: '50%', background: '#ffe4e6',
              display: 'flex', alignItems: 'center', justifyContent: 'center'
            }}>
              <ShieldAlert size={38} color="#e11d48" />
            </div>

            <h2 style={{ color: '#be123c', fontSize: '1.35rem', fontWeight: 800, marginBottom: '0.4rem' }}>
              Accident Detected!
            </h2>
            <p style={{ color: '#334155', fontSize: '0.88rem', fontWeight: 600, marginBottom: '1.2rem' }}>
              Sending automatic Emergency SOS with live GPS & camera photos in:
            </p>

            <div style={{
              fontSize: '3.6rem',
              fontWeight: 900,
              color: '#e11d48',
              lineHeight: 1,
              marginBottom: '1.4rem'
            }}>
              {countdown}s
            </div>

            <button
              type="button"
              onClick={handleCancelCrash}
              style={{
                width: '100%',
                padding: '1rem',
                borderRadius: '16px',
                border: 'none',
                background: 'linear-gradient(135deg, #059669 0%, #047857 100%)',
                color: '#ffffff',
                fontSize: '1rem',
                fontWeight: 800,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '0.5rem',
                boxShadow: '0 10px 24px rgba(5, 150, 105, 0.35)'
              }}
            >
              <X size={20} /> I'm Okay (Cancel Alert)
            </button>
          </div>
        </div>
      )}
    </>
  );
}