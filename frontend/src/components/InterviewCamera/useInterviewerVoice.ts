import { useEffect, useRef, useState } from "react";

export function useInterviewerVoice() {
  const supported = typeof window !== "undefined" && "speechSynthesis" in window && "SpeechSynthesisUtterance" in window;
  const [enabled, setEnabled] = useState(supported);
  const [speaking, setSpeaking] = useState(false);
  const [voiceError, setVoiceError] = useState(false);
  const enabledRef = useRef(supported);
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);

  useEffect(() => () => {
    if (utteranceRef.current) {
      utteranceRef.current = null;
      window.speechSynthesis.cancel();
    }
  }, []);

  function stop() {
    if (utteranceRef.current) {
      utteranceRef.current = null;
      window.speechSynthesis.cancel();
    }
    setSpeaking(false);
  }

  function toggle() {
    if (!supported) return;
    enabledRef.current = !enabledRef.current;
    setEnabled(enabledRef.current);
    setVoiceError(false);
    if (!enabledRef.current) stop();
  }

  function speak(text: string) {
    if (!supported || !enabledRef.current || !text.trim()) return;
    stop();
    setVoiceError(false);
    const speechText = text.replace(/```[\s\S]*?```/g, "Please refer to the code in the transcript.");
    const utterance = new SpeechSynthesisUtterance(speechText);
    utterance.lang = "en-US";
    utterance.rate = 0.95;
    utteranceRef.current = utterance;

    utterance.onstart = () => {
      if (utteranceRef.current === utterance) setSpeaking(true);
    };
    const finish = () => {
      if (utteranceRef.current !== utterance) return;
      utteranceRef.current = null;
      setSpeaking(false);
    };
    utterance.onend = finish;
    utterance.onerror = () => {
      if (utteranceRef.current !== utterance) return;
      finish();
      setVoiceError(true);
    };
    try {
      window.speechSynthesis.speak(utterance);
    } catch {
      finish();
      setVoiceError(true);
    }
  }

  return { supported, enabled, speaking, voiceError, toggle, speak, stop };
}
