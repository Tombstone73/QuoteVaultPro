import { isFolder, type FolderStyle } from "@shared/cartonStudio/shared";
import { FolderArt } from "./FolderArt";
import { useId } from "react";

export type Illustration =
  | FolderStyle
  | "roll"
  | "hinged"
  | "tabs"
  | "front"
  | "grid"
  | "pocket"
  | "single"
  | "double"
  | "tray"
  | "0300"
  | "CJ-D"
  | "CJ-N"
  | "0201"
  | "0202"
  | "0203";

/** Fixed oblique schematics for recognition only. No dimensions come from this art. */
export function PackageArt({ kind }: { kind: Illustration }) {
  const id = useId();
  const light = "url(#" + id + "-light)";
  const kraft = "url(#" + id + "-kraft)";
  const side = "#b27b44";
  const seam = { "0201": 0.5, "0202": 0.75, "0203": 1 };
  const flap = seam[kind as keyof typeof seam];
  const height = kind === "pocket" ? 17 : 28;
  const hinged = kind === "hinged" || kind === "tabs" || kind === "front";
  const leg = (
    <g>
      <path fill={side} d="M49 48L13 108L55 118Z" />
      <path fill={kraft} d="M23 93l29-6 1 12-35 5Z" />
      <path strokeDasharray="3 3" d="M47 51l6 64" />
    </g>
  );
  return (
    <svg
      className="package-art"
      viewBox={kind === "0300" ? "0 -18 200 140" : "0 0 200 140"}
      aria-hidden="true"
      stroke="#744c26"
      strokeWidth="1.55"
      strokeLinejoin="round"
      strokeLinecap="round"
      fill={light}
    >
      <defs>
        <linearGradient id={id + "-light"} x1="0" x2=".4" y2="1">
          <stop stopColor="#fff0cd" />
          <stop offset="1" stopColor="#ebc28a" />
        </linearGradient>
        <linearGradient id={id + "-kraft"} x1="0" x2="1" y2=".4">
          <stop stopColor="#f1c88b" />
          <stop offset="1" stopColor="#d7a264" />
        </linearGradient>
      </defs>
      {isFolder(kind) ? (
        <FolderArt code={kind} kraft={kraft} light={light} />
      ) : kind === "CJ-D" || kind === "CJ-N" ? (
        <g>
          {/* End returns fold beneath the two opposing covers. */}
          <path fill={kraft} d="M18 67L125 94L182 61L75 34Z" />
          <path fill={side} d="M18 67V86L125 114V94Z" />
          <path fill={side} d="M125 94V114L182 80V61Z" />
          <path d="M18 67L75 34L94 39L37 72Z" />
          <path d="M105 89L162 56L182 61L125 94Z" />
          <path fill={kraft} d="M75 34L182 61L175 32L68 5Z" />
          <path d="M18 67L125 94L113 124L6 97Z" />
          <path
            strokeDasharray="3 3"
            fill="none"
            d="M18 67L125 94M75 34L182 61"
          />
          {kind === "CJ-D" && (
            <g fill="#c88b4d">
              <path d="M75 34L68 5L49 15L56 45Z" />
              <path d="M182 61L175 32L190 42L197 70Z" />
              <path d="M125 94L113 124L138 111L149 81Z" />
              <path d="M18 67L6 97L2 76L14 48Z" />
              <path
                strokeDasharray="3 2"
                d="M125 94L149 81M18 67L14 48M75 34L56 45M182 61L197 70"
              />
            </g>
          )}
        </g>
      ) : flap ? (
        <g>
          <path fill={kraft} d="M14 53l114 27v48L14 101Z" />
          <path fill={side} d="M128 80l58-32v48l-58 32Z" />
          <path d="M14 53l58-32 114 27-58 32Z" />
          <g transform="matrix(114 27 58 -32 14 53)" stroke="none">
            <rect width="1" height={flap} fill="#f7dcae" />
            {flap > 0.5 && (
              <rect
                width="1"
                y={1 - flap}
                height={2 * flap - 1}
                fill="#d69138"
                opacity=".5"
              />
            )}
          </g>
          <path fill="none" d="M14 53l58-32 114 27-58 32Z" />
          <path
            strokeWidth="2.8"
            d={`M${14 + 58 * flap} ${53 - 32 * flap}l114 27`}
          />
          <g
            transform="matrix(1 .237 0 1 23 77)"
            stroke="#85562a"
            fill="none"
            strokeWidth="2"
          >
            <path d="M0 15h16M4 12V2m-3 4 3-4 3 4m5 6V2m-3 4 3-4 3 4" />
            <path d="M74 2v13m4-13v13m3-13v13m5-13v13m4-13v13m3-13v13m4-13v13" />
          </g>
        </g>
      ) : kind === "single" || kind === "double" ? (
        <g transform="translate(12 -5)">
          <path d="M38 10l113 25 14 100-113-25Z" />
          <path stroke="#c99151" fill="none" d="M148 35l13 96-108-24" />
          {leg}
          {kind === "double" && <g transform="translate(77 17)">{leg}</g>}
        </g>
      ) : (
        <g transform={hinged ? undefined : "translate(0 -11)"}>
          {hinged && (
            <g>
              <path fill={kraft} d="M72 40L60 4l114 27 12 36Z" />
              <path strokeDasharray="3 3" d="M64 14l114 27" />
              {kind === "tabs" && (
                <path d="M60 4L45 17l6 20 21 3ZM174 31l22 17v14l-10 5Z" />
              )}
            </g>
          )}
          {kind === "0300" && (
            <g transform="translate(0 -42)">
              <path fill={kraft} d="M14 72l114 27v12L14 84Z" />
              <path fill={side} d="M128 99l58-32v12l-58 32Z" />
              <path d="M14 72l58-32 114 27-58 32Z" />
            </g>
          )}
          <path
            fill="#9d6636"
            d={`M14 72l58-32v${height}L14 ${72 + height}Z`}
          />
          <path
            fill="#c78f52"
            d={`M72 40l114 27v${height}L72 ${40 + height}Z`}
          />
          <path
            transform={`translate(0 ${height})`}
            d="M14 72l58-32 114 27-58 32Z"
          />
          {kind === "grid" && (
            <g>
              <path fill={kraft} d="M43 56l114 27v28L43 84Z" />
              <path
                fill={side}
                d="M109 49L79 65v28l30-16Zm37 9-30 16v28l30-16Z"
              />
              <path
                fill="#d0995b"
                d="M79 65L51 81v28l28-16Zm37 9L88 90v28l28-16Z"
              />
            </g>
          )}
          {kind === "pocket" && (
            <g>
              <path d="M14 72l58-32 114 27-58 32Z" />
              <path fill="#764e2a" d="M52 70l29-16 67 16-29 16Z" />
            </g>
          )}
          <path fill={kraft} d={`M14 72l114 27v${height}L14 ${72 + height}Z`} />
          <path fill={side} d={`M128 99l58-32v${height}l-58 32Z`} />
          {(kind === "roll" || kind === "hinged") && (
            <path d="M14 72l58-32 11 3-58 32ZM128 99l58-32-11-3-58 32Z" />
          )}
          {kind === "front" && <path d="M52 81l37 9v12l-6 4-25-6-6-7Z" />}
        </g>
      )}
    </svg>
  );
}
