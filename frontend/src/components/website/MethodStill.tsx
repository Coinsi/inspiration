import type { CreativeMethod } from "@/lib/creativeMethods";

export default function MethodStill({ method }: { method: CreativeMethod }) {
  const footage = method.target === null;
  return (
    <div className={`method-still ${footage ? "method-still-square" : ""}`}>
      <img
        src={footage ? "/images/studio-scenes.webp" : "/images/cinema-triptych.webp"}
        alt=""
        className={method.target === "shot" ? "method-frame-first" : "method-frame-middle"}
      />
    </div>
  );
}
