import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { AIRequestError, aiErrorCode, postAIJSON, streamAIMessage } from "../api";
import InterviewCamera from "../components/InterviewCamera";
import { useInterviewerVoice } from "../components/InterviewCamera/useInterviewerVoice";
import { useStore } from "../store";

interface Message { id: string; role: "user" | "interviewer"; content: string; }
interface Turn { id: string; text: string; showUser: boolean; }
type MicStatus = "off" | "requesting" | "recording" | "transcribing";
interface AudioCapture { recorder: MediaRecorder; stream: MediaStream; chunks: Blob[]; }

const TYPE_OPTIONS = [
  ["technical", "Technical"],
  ["system_design", "System Design"],
  ["hr", "HR"],
  ["behavioral", "Behavioral"],
] as const;

function newTurn(text: string, showUser = true): Turn {
  return { id: crypto.randomUUID(), text, showUser };
}
function questionError(error: unknown): string {
  switch (aiErrorCode(error)) {
    case "RATE_LIMIT":
      return "The AI interviewer is busy right now. Wait a moment and try again.";
    case "AUTHENTICATION_FAILED":
      return "The AI interviewer couldn't connect. Check your API configuration and try again.";
    default:
      return "The AI interviewer couldn't connect right now. Your interview is still open. Try again.";
  }
}

function releaseCapture(capture: AudioCapture | null) {
  if (!capture) return;
  capture.recorder.onstop = null;
  if (capture.recorder.state !== "inactive") capture.recorder.stop();
  capture.stream.getTracks().forEach((track) => track.stop());
}

function audioDataURL(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve((reader.result as string).split(",")[1]);
    reader.onerror = () => reject(new Error("Could not read audio"));
    reader.readAsDataURL(blob);
  });
}

export default function InterviewPage() {
  const setTutorContext = useStore((s) => s.setTutorContext);
  const [type, setType] = useState<"technical" | "hr" | "system_design" | "behavioral">("technical");
  const [difficulty, setDiff] = useState("medium");
  const [started, setStarted] = useState(false);
  const [starting, setStarting] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [failedTurn, setFailedTurn] = useState<Turn | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [micStatus, setMicStatus] = useState<MicStatus>("off");
  const [micError, setMicError] = useState<string | null>(null);
  const [debrief, setDebrief] = useState<string | null>(null);
  const [debriefing, setDebriefing] = useState(false);
  const [debriefError, setDebriefError] = useState<string | null>(null);

  const voice = useInterviewerVoice();
  const transcriptRef = useRef<HTMLDivElement>(null);
  const requestRef = useRef<AbortController | null>(null);
  const captureRef = useRef<AudioCapture | null>(null);
  const micRequestRef = useRef(0);
  const transcriptionRef = useRef<AbortController | null>(null);

  useEffect(() => { setTutorContext({ page: "interview" }); }, [setTutorContext]);

  useEffect(() => {
    const transcript = transcriptRef.current;
    if (transcript) transcript.scrollTop = transcript.scrollHeight;
  }, [messages, requestError]);

  useEffect(() => () => {
    requestRef.current?.abort();
    transcriptionRef.current?.abort();
    micRequestRef.current += 1;
    releaseCapture(captureRef.current);
    captureRef.current = null;
  }, []);

  async function submitTurn(turn: Turn) {
    if (requestRef.current) return;
    const controller = new AbortController();
    requestRef.current = controller;
    voice.stop();
    setLoading(true);
    setReconnecting(false);
    setRequestError(null);
    setFailedTurn(null);
    setDebriefError(null);

    const userId = turn.id + "-user";
    const responseId = turn.id + "-interviewer";
    setMessages((previous) => {
      const next = previous.filter((message) => message.id !== responseId);
      if (turn.showUser && !next.some((message) => message.id === userId)) {
        next.push({ id: userId, role: "user", content: turn.text });
      }
      next.push({ id: responseId, role: "interviewer", content: "" });
      return next;
    });

    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        let answer = "";
        try {
          await streamAIMessage("/interview/message", {
            message: turn.text,
            request_id: turn.id,
            interview_type: type,
            difficulty,
          }, (token) => {
            if (controller.signal.aborted) return;
            setReconnecting(false);
            answer += token;
            setMessages((previous) => previous.map((message) => (
              message.id === responseId ? { ...message, content: answer } : message
            )));
          }, controller.signal);

          if (!answer.trim()) throw new AIRequestError("NO_RESPONSE");
          if (!controller.signal.aborted) voice.speak(answer);
          break;
        } catch (error) {
          if (controller.signal.aborted) return;
          const retryable = ["SERVICE_UNAVAILABLE", "CONNECTION_LOST", "NO_RESPONSE"].includes(aiErrorCode(error));
          if (attempt !== 0 || !retryable) throw error;

          setReconnecting(true);
          setMessages((previous) => previous.map((message) => message.id === responseId ? { ...message, content: "" } : message));
          await new Promise((resolve) => window.setTimeout(resolve, 1200));
          if (controller.signal.aborted) return;
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setMessages((previous) => previous.filter((message) => message.id !== responseId));
        setRequestError(questionError(error));
        setFailedTurn(turn);
      }
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null;
        setLoading(false);
        setReconnecting(false);
      }
    }
  }

  async function start() {
    if (requestRef.current) return;
    const controller = new AbortController();
    requestRef.current = controller;
    setStarting(true);
    setRequestError(null);
    let ready = false;
    try {
      await postAIJSON("/interview/reset", {}, controller.signal);
      if (!controller.signal.aborted) {
        ready = true;
        setMessages([]);
        setDebrief(null);
        setFailedTurn(null);
        setInput("");
        setMicError(null);
        setStarted(true);
      }
    } catch {
      if (!controller.signal.aborted) setRequestError("Couldn't start the interview. Check your connection and try again.");
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null;
        setStarting(false);
      }
    }
    if (ready) void submitTurn(newTurn("Hello, I'm ready to start the interview.", false));
  }

  function sendAnswer() {
    const answer = input.trim();
    if (!answer || loading || failedTurn || micStatus !== "off") return;
    setInput("");
    void submitTurn(newTurn(answer));
  }

  function editPendingAnswer() {
    if (!failedTurn?.showUser) return;
    setInput(failedTurn.text);
    setMessages((previous) => previous.filter((message) => message.id !== failedTurn.id + "-user"));
    setFailedTurn(null);
    setRequestError(null);
  }

  function cancelMicrophone() {
    micRequestRef.current += 1;
    transcriptionRef.current?.abort();
    transcriptionRef.current = null;
    releaseCapture(captureRef.current);
    captureRef.current = null;
    setMicStatus("off");
  }

  async function startRecording() {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setMicError("Microphone recording requires a supported browser.");
      return;
    }

    voice.stop();
    setMicStatus("requesting");
    setMicError(null);
    const request = ++micRequestRef.current;
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (micRequestRef.current !== request) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      const recorder = MediaRecorder.isTypeSupported("audio/webm")
        ? new MediaRecorder(stream, { mimeType: "audio/webm" })
        : new MediaRecorder(stream);
      const capture = { recorder, stream, chunks: [] as Blob[] };
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) capture.chunks.push(event.data);
      };
      recorder.start();
      captureRef.current = capture;
      setMicStatus("recording");
    } catch (error) {
      stream?.getTracks().forEach((track) => track.stop());
      if (micRequestRef.current === request) {
        setMicStatus("off");
        setMicError(error instanceof DOMException && error.name === "NotAllowedError"
          ? "Microphone access denied. Allow access in your browser to use voice answers."
          : "Couldn't start your microphone. Please try again.");
      }
    }
  }

  function stopRecording() {
    const capture = captureRef.current;
    if (!capture || capture.recorder.state === "inactive") return;
    const generation = micRequestRef.current;
    setMicStatus("transcribing");

    capture.recorder.onstop = async () => {
      capture.stream.getTracks().forEach((track) => track.stop());
      if (captureRef.current === capture) captureRef.current = null;
      if (micRequestRef.current !== generation) return;
      const controller = new AbortController();
      transcriptionRef.current = controller;
      try {
        const mime = capture.recorder.mimeType || capture.chunks[0]?.type || "audio/webm";
        const blob = new Blob(capture.chunks, { type: mime });
        if (!blob.size) throw new AIRequestError("NO_SPEECH");
        const audio = await audioDataURL(blob);
        if (controller.signal.aborted) return;
        const { text } = await postAIJSON<{ text: string }>("/interview/transcribe", {
          audio_b64: audio,
          mime_type: mime.split(";")[0],
        }, controller.signal);
        if (!controller.signal.aborted && micRequestRef.current === generation) {
          if (!text.trim()) throw new AIRequestError("NO_SPEECH");
          setInput((draft) => draft.trim() ? draft + " " + text : text);
        }
      } catch (error) {
        if (!controller.signal.aborted && micRequestRef.current === generation) {
          setMicError(aiErrorCode(error) === "NO_SPEECH"
            ? "Couldn't hear an answer. Try recording again or type your response."
            : "Couldn't transcribe your answer. Try again or type your response.");
        }
      } finally {
        if (transcriptionRef.current === controller) {
          transcriptionRef.current = null;
          setMicStatus("off");
        }
      }
    };

    capture.recorder.stop();
  }

  function toggleMicrophone() {
    if (micStatus === "recording") stopRecording();
    else if (micStatus === "requesting" || micStatus === "transcribing") cancelMicrophone();
    else void startRecording();
  }

  async function endInterview() {
    if (debriefing) return;
    requestRef.current?.abort();
    voice.stop();
    cancelMicrophone();
    setLoading(false);
    setReconnecting(false);
    setDebriefing(true);
    setDebriefError(null);
    const controller = new AbortController();
    requestRef.current = controller;

    try {
      const result = await postAIJSON<{ debrief: string }>("/interview/debrief", {}, controller.signal);
      if (!controller.signal.aborted) setDebrief(result.debrief);
    } catch {
      if (!controller.signal.aborted) setDebriefError("Couldn't generate your interview feedback. Your conversation is saved. Try again.");
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null;
        setDebriefing(false);
      }
    }
  }

  function newInterview() {
    voice.stop();
    cancelMicrophone();
    setStarted(false);
    setDebrief(null);
    setMessages([]);
    setRequestError(null);
    setFailedTurn(null);
    setDebriefError(null);
  }

  if (debriefing) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <div className="glass p-10 text-center space-y-3">
          <p className="text-xl font-semibold text-violet-100">Preparing your interview feedback</p>
          <p role="status" className="animate-pulse text-sm text-violet-400">The AI interviewer is reviewing your conversation…</p>
        </div>
      </div>
    );
  }

  if (debrief !== null) {
    return (
      <div className="max-w-3xl space-y-5">
        <div className="flex flex-wrap items-center gap-4">
          <button onClick={newInterview} className="text-violet-400 hover:text-violet-100 text-sm transition-colors">
            ← New Interview
          </button>
          <h1 className="text-xl font-bold text-violet-50">Interview Debrief</h1>
        </div>
        <div className="glass p-6 prose-rpg">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{debrief}</ReactMarkdown>
        </div>
        <button
          onClick={() => {
            const url = URL.createObjectURL(new Blob([debrief], { type: "text/markdown" }));
            const anchor = Object.assign(document.createElement("a"), { href: url, download: "interview-debrief.md" });
            anchor.click();
            URL.revokeObjectURL(url);
          }}
          className="text-xs text-violet-400 hover:text-violet-200 transition-colors"
        >
          ↓ Download as Markdown
        </button>
      </div>
    );
  }

  if (!started) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[65vh]">
        <div className="w-full max-w-md space-y-6">
          <div className="text-center">
            <div className="mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-2xl border border-violet-500/30 bg-violet-500/10 text-3xl">🎯</div>
            <h1 className="text-3xl font-bold text-violet-50 mb-2">Mock Interview</h1>
            <p className="text-sm text-violet-400">Practice face-to-face with your AI interviewer.</p>
          </div>

          <div className="glass p-6 space-y-5">
            <div>
              <p className="text-xs font-semibold text-violet-400 uppercase tracking-widest mb-5">Interview type</p>
              <div className="grid grid-cols-2 gap-3">
                {TYPE_OPTIONS.map(([value, label]) => (
                  <button key={value} onClick={() => setType(value)} disabled={starting}
                    className={"py-2.5 rounded-xl text-sm font-medium transition-all " + (
                      type === value
                        ? "bg-violet-600 text-violet-50 border border-violet-400/50 shadow-[0_0_12px_rgba(139,92,246,0.45)]"
                        : "bg-[#150830] border border-violet-400/20 text-violet-400 hover:text-violet-100 hover:border-violet-400/50"
                    )}>
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label htmlFor="difficulty" className="block text-xs font-semibold text-violet-400 uppercase tracking-widest mb-3">Difficulty</label>
              <select id="difficulty" value={difficulty} disabled={starting} onChange={(event) => setDiff(event.target.value)}
                className="w-full glass-input rounded-xl px-4 py-3 text-sm text-violet-100 outline-none focus:ring-1 focus:ring-violet-400/50 appearance-none cursor-pointer">
                <option value="easy">Easy</option>
                <option value="medium">Medium</option>
                <option value="hard">Hard</option>
              </select>
            </div>

            {requestError && <p role="alert" className="text-sm text-amber-300">{requestError}</p>}
            <button onClick={start} disabled={starting}
              className="w-full py-3 bg-violet-500 hover:bg-violet-400 rounded-lg text-sm font-semibold transition-all shadow-[0_0_14px_rgba(139,92,246,0.5)] disabled:opacity-50">
              {starting ? "Connecting…" : "Start Interview"}
            </button>
            <p className="text-center text-xs text-violet-400">Camera and microphone controls are available in the interview.</p>
          </div>
        </div>
      </div>
    );
  }

  const interviewerStatus = failedTurn ? "Connection interrupted"
    : reconnecting ? "Reconnecting…"
    : loading ? "Thinking…"
    : voice.speaking ? "Speaking"
    : micStatus === "recording" ? "Listening"
    : micStatus === "transcribing" ? "Transcribing…"
    : "Ready";
  const lastQuestion = [...messages].reverse().find((message) => message.role === "interviewer" && message.content.trim());
  const micLabel = micStatus === "recording" ? "Stop & transcribe"
    : micStatus === "requesting" ? "Cancel mic"
    : micStatus === "transcribing" ? "Cancel transcription"
    : "Record answer";
  const answerDisabled = loading || micStatus !== "off" || !!failedTurn;

  return (
    <div className="flex flex-col gap-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-violet-50">Mock Interview</h1>
          <p className="mt-1 text-sm text-violet-400">{TYPE_OPTIONS.find(([value]) => value === type)?.[1]} · {difficulty.charAt(0).toUpperCase() + difficulty.slice(1)}</p>
        </div>
        <div className="flex items-center gap-2 rounded-full border border-violet-500/30 bg-violet-500/10 px-3 py-1.5 text-xs text-violet-200">
          <span className={"h-2 w-2 rounded-full " + (failedTurn ? "bg-amber-400" : "bg-emerald-400")} />
          {failedTurn ? "Reconnect" : "Interview in progress"}
        </div>
      </header>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,2.1fr)_minmax(285px,1fr)] lg:h-[calc(100vh-8.5rem)] lg:min-h-[460px]">
        <InterviewCamera controls={
          <>
            <button type="button" aria-pressed={micStatus === "recording"} disabled={loading || !!failedTurn}
              onClick={toggleMicrophone}
              className={"flex items-center justify-center gap-2 rounded-full border px-4 py-2.5 text-xs font-medium transition-colors disabled:opacity-40 " + (micStatus === "recording"
                ? "border-red-400/70 bg-red-600/30 text-red-100 hover:bg-red-600/50"
                : "border-violet-400/30 bg-[#1c1038] text-violet-200 hover:border-violet-400/60")}>
              <span aria-hidden="true">🎙</span> {micLabel}
            </button>
            <button type="button" aria-pressed={voice.enabled} disabled={!voice.supported} onClick={voice.toggle}
              className="flex items-center gap-2 rounded-full border border-violet-400/30 bg-[#1c1038] px-4 py-2.5 text-xs font-medium text-violet-200 hover:border-violet-400/60 disabled:opacity-40">
              <span aria-hidden="true">{voice.enabled ? "🔊" : "🔇"}</span>
              {voice.supported ? (voice.enabled ? "Speaker on" : "Speaker off") : "Voice unavailable"}
            </button>
            <button type="button" onClick={endInterview}
              className="rounded-full border border-red-400/40 bg-red-600 px-5 py-2.5 text-xs font-semibold text-white shadow-[0_0_15px_rgba(239,68,68,0.2)] hover:bg-red-500">
              End interview
            </button>
          </>
        } />

        <aside aria-label="AI interviewer and transcript" className="flex min-h-[320px] min-w-0 flex-col overflow-hidden rounded-xl border border-violet-500/30 bg-[#0d0820]">
          <div className="border-b border-violet-500/20 bg-[#100922] p-4 shrink-0">
            <div className="flex items-center gap-3">
              <div className={"flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-violet-400/40 bg-violet-500/15 text-lg font-bold text-violet-100 " + (voice.speaking ? "animate-pulse shadow-[0_0_18px_rgba(139,92,246,0.5)]" : "")}>AI</div>
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-violet-50">AI Interviewer</h2>
                <p role="status" className={"mt-1 text-xs " + (failedTurn ? "text-amber-300" : "text-violet-400")}>{interviewerStatus}</p>
              </div>
              {lastQuestion && voice.enabled && !loading && micStatus === "off" && (
                <button type="button" onClick={() => voice.speaking ? voice.stop() : voice.speak(lastQuestion.content)}
                  className="ml-auto shrink-0 rounded-md border border-violet-500/30 px-2.5 py-1.5 text-xs text-violet-300 hover:border-violet-400/70">
                  {voice.speaking ? "Stop voice" : "Replay"}
                </button>
              )}
            </div>
            {voice.voiceError && <p className="mt-2 text-xs text-amber-300">Voice playback is unavailable. You can still read the transcript.</p>}
            {!voice.supported && <p className="mt-2 text-xs text-violet-400">Read the transcript to follow the interview.</p>}
          </div>

          <div ref={transcriptRef} className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4" aria-label="Interview transcript">
            <h3 className="text-xs font-semibold uppercase tracking-widest text-violet-400">Conversation</h3>
            {messages.map((message) => (
              <div key={message.id}>
                <p className={"mb-1.5 text-[11px] font-medium " + (message.role === "user" ? "text-right text-violet-400" : "text-violet-300")}>
                  {message.role === "user" ? "You" : "AI Interviewer"}
                </p>
                <div className={"whitespace-pre-wrap break-words rounded-xl border px-4 py-3 text-sm leading-relaxed " + (message.role === "user"
                  ? "ml-5 border-violet-500/30 bg-violet-500/15 text-violet-50"
                  : "mr-2 border-violet-500/20 bg-[#150d2c] text-violet-100")}>
                  {message.content || <span className="animate-pulse text-violet-400">{reconnecting ? "Reconnecting to your interviewer…" : "Preparing your question…"}</span>}
                </div>
              </div>
            ))}

            {requestError && (
              <div role="alert" className="space-y-3 rounded-xl border border-amber-400/30 bg-amber-400/5 p-4">
                <p className="text-sm leading-relaxed text-amber-100">{requestError}</p>
                {failedTurn && (
                  <div className="flex flex-wrap gap-2">
                    <button type="button" onClick={() => submitTurn(failedTurn)}
                      className="rounded-lg bg-violet-500 px-3 py-2 text-xs font-semibold text-white hover:bg-violet-400">Try again</button>
                    {failedTurn.showUser && (
                      <button type="button" onClick={editPendingAnswer}
                        className="rounded-lg border border-violet-500/30 px-3 py-2 text-xs text-violet-200 hover:border-violet-400/60">Edit answer</button>
                    )}
                  </div>
                )}
              </div>
            )}
            {debriefError && (
              <div role="alert" className="space-y-2 rounded-xl border border-amber-400/30 bg-amber-400/5 p-4">
                <p className="text-sm text-amber-100">{debriefError}</p>
                <button type="button" onClick={endInterview} className="rounded-lg bg-violet-500 px-3 py-2 text-xs font-semibold text-white">Retry feedback</button>
              </div>
            )}
          </div>

          <div className="shrink-0 space-y-2 border-t border-violet-500/20 bg-[#100922] p-3">
            {micError && <p role="alert" className="text-xs text-amber-300">{micError}</p>}
            {micStatus !== "off" && <p role="status" className="text-xs text-violet-300">{micStatus === "recording" ? "Recording… stop to transcribe your answer." : micStatus === "transcribing" ? "Transcribing your answer…" : "Waiting for microphone access…"}</p>}
            <form onSubmit={(event) => { event.preventDefault(); sendAnswer(); }} className="flex gap-2">
              <textarea aria-label="Your answer" className="min-h-[44px] min-w-0 flex-1 resize-none rounded-lg border border-violet-500/30 bg-[#080418] px-3 py-2.5 text-sm text-violet-50 placeholder:text-violet-500/70 focus:outline-none focus:ring-1 focus:ring-violet-400/70 disabled:opacity-40"
                placeholder={failedTurn ? "Retry or edit your answer" : "Type your answer…"}
                value={input} rows={2} disabled={answerDisabled}
                onChange={(event) => setInput(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); sendAnswer(); } }}
              />
              <button type="submit" disabled={answerDisabled || !input.trim()}
                className="self-end rounded-lg bg-violet-500 px-4 py-2.5 text-xs font-semibold text-white hover:bg-violet-400 disabled:opacity-40">Send</button>
            </form>
          </div>
        </aside>
      </div>
    </div>
  );
}
