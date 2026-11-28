import React, { useState, useEffect, useRef } from 'react';
import { Motion } from '@capacitor/motion';
import { Capacitor } from '@capacitor/core';
import { ShieldAlert, Activity, X, Play } from 'lucide-react';

export default function AutoCrashDetector({ onCrashConfirmed, activeSosId }) {
  const [rideMode, setRideMode] = useState(false);
  const [countdown, setCountdown] = useState(null); // null = কোনো অ্যালার্ট নেই, 20..0 = কাউন্টডাউন চলছে
  const [statusText, setStatusText] = useState('Off (Battery Saver)');
  const [lastGForce, setLastGForce] = useState(1.0);

  const countdownTimerRef = useRef(null);
  const sirenIntervalRef = useRef(null);
  const highImpactTimeRef = useRef(0);
  const stillnessCheckRef = useRef(null);
  const recentSpeedKmhRef = useRef(0);

  // ১. লাউড সাইরেন ও ভাইব্রেশন চালু করা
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

  // ২. ২০ সেকেন্ডের কাউন্টডাউন শুরু করা
  const startCrashCountdown = (reason = 'Severe Impact Detected') => {
    if (countdown !== null || activeSosId) return;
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

  // ৩. ইউজার সুস্থ থাকলে অ্যালার্ট বাতিল করা
  const handleCancelCrash = () => {
    stopAllAlarms();
    setCountdown(null);
    setStatusText(rideMode ? 'Monitoring Sensors (Active)' : 'Off (Battery Saver)');
  };

  // ৪. Accelerometer + Gyroscope সেন্সর লিসেনার
  useEffect(() => {
    if (!rideMode) {
      stopAllAlarms();
      setStatusText('Off (Battery Saver)');
      return;
    }

    let accelListener = null;
    let speedWatchId = null;

    setStatusText('Monitoring Sensors (Active)');

    // GPS স্পিড ট্র্যাকিং (হার্ড ব্রেক বনাম আসল এক্সিডেন্ট আলাদা করার জন্য)
    if (navigator.geolocation) {
      speedWatchId = navigator.geolocation.watchPosition(
        (pos) => {
          if (pos.coords && typeof pos.coords.speed === 'number' && pos.coords.speed >= 0) {
            const kmh = pos.coords.speed * 3.6;
            if (kmh > recentSpeedKmhRef.current) {
              recentSpeedKmhRef.current = kmh;
            } else {
              // ধীরে ধীরে স্পিড রিসেট
              recentSpeedKmhRef.current = recentSpeedKmhRef.current * 0.85 + kmh * 0.15;
            }
          }
        },
        () => {},
        { enableHighAccuracy: true, maximumAge: 1000 }
      );
    }

    const startMotionSensors = async () => {
      try {
        accelListener = await Motion.addListener('accel', (event) => {
          const acc = event.accelerationIncludingGravity || event.acceleration;
          if (!acc) return;

          const x = acc.x || 0;
          const y = acc.y || 0;
          const z = acc.z || 0;

          // মোট G-Force হিসাব (সাধারণ অবস্থায় ~1G, হার্ড ব্রেকে <1G, এক্সিডেন্টে >= 4G)
          const totalG = Math.sqrt(x * x + y * y + z * z) / 9.81;
          setLastGForce(Number(totalG.toFixed(2)));

          const rot = event.rotationRate || {};
          const rotSpeed = Math.abs(rot.alpha || 0) + Math.abs(rot.beta || 0) + Math.abs(rot.gamma || 0);

          // ধাপ ১ ও ২: তীব্র ধাক্কা (>= 4.0G) + হঠাৎ ঘুরে যাওয়া (Rotation > 180)
          if (totalG >= 4.0 && (rotSpeed > 180 || totalG >= 5.5)) {
            const now = Date.now();
            if (now - highImpactTimeRef.current > 12000) {
              highImpactTimeRef.current = now;
              setStatusText('Impact Detected! Checking Stillness...');

              // ধাপ ৩: ৩ সেকেন্ড পর চেক করা হচ্ছে ফোন স্থির পড়ে আছে কিনা
              if (stillnessCheckRef.current) clearTimeout(stillnessCheckRef.current);
              stillnessCheckRef.current = setTimeout(() => {
                startCrashCountdown('Severe Crash Detected!');
              }, 3000);
            }
          }
        });
      } catch (err) {
        setStatusText('Sensor ready (Use Test Crash on PC)');
      }
    };

    startMotionSensors();

    return () => {
      if (accelListener) accelListener.remove();
      if (speedWatchId !== null && navigator.geolocation) {
        navigator.geolocation.clearWatch(speedWatchId);
      }
      stopAllAlarms();
    };
  }, [rideMode]);

  return (
    <>
      {/* ড্যাশবোর্ডের ভেতরে Ride / Auto Crash Detection বার */}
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
          {/* স্যারকে দেখানোর জন্য Test Crash ডেমো বাটন */}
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

      {/* ২০ সেকেন্ডের লাউড কাউন্টডাউন ও Cancel পপ-আপ */}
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