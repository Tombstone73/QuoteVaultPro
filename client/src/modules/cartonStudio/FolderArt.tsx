import type { FolderStyle } from "@shared/cartonStudio/shared";

// Original oblique views. The open edges expose the closure and folded layers.
export function FolderArt({
  code,
  kraft,
  light,
}: {
  code: FolderStyle;
  kraft: string;
  light: string;
}) {
  const shadow = "#ab7038",
    edge = "#ffe9b8",
    inside = "#ce985c";
  if (code === "0409")
    return (
      <g>
        <path fill={inside} d="M18 81L151 41L185 57L52 97Z" />
        <path fill={kraft} d="M52 97L185 57V79L52 120Z" />
        <path fill={light} d="M18 81L151 41L139 15L6 54Z" />
        <path fill={kraft} d="M6 54L139 15L126 9L2 45Z" />
        <path fill={shadow} d="M18 81L52 97V119L18 103Z" />
        <path fill={light} d="M18 81L52 97L40 106L6 90Z" />
        <path fill={inside} d="M151 41L185 57L191 37L157 21Z" />
        <path strokeDasharray="3 3" fill="none" d="M55 100L181 62" />
      </g>
    );
  const ears = code === "0427",
    front = code === "0426";
  if (front || ears)
    return (
      <g>
        <path fill={light} d="M62 61L161 80L169 42L70 22Z" />
        <path fill={kraft} d="M70 22L169 42L158 22L60 3Z" />
        {ears && (
          <path
            fill={inside}
            d="M60 3 Q36 7 52 25L70 22Z M158 22Q181 19 188 37L169 42Z"
          />
        )}
        <path
          fill={inside}
          d="M62 61L70 22L47 34L42 63Z M161 80L169 42L193 52L183 82Z"
        />
        <path fill={shadow} d="M62 61L161 80V107L62 88Z" />
        <path fill={inside} d="M62 61L17 88V114L62 88Z" />
        <path fill={kraft} d="M17 114L62 88L161 107L116 134Z" />
        <path fill={shadow} d="M116 108L161 80V107L116 134Z" />
        <path fill={light} d="M17 88L116 108V134L17 114Z" />
        {ears ? (
          <path
            fill={edge}
            d="M17 88L62 61L69 63L24 90Z M109 106L154 79L161 80L116 108Z"
          />
        ) : (
          <path fill={edge} d="M17 88L24 84L123 104L116 108Z" />
        )}
        <path
          fill="none"
          stroke="#9c6735"
          strokeWidth="1"
          d="M113 112V131M20 92V112"
        />
      </g>
    );
  const air = code === "0403",
    double = code === "0407",
    full = code === "0402",
    wrap = code === "0400";
  return (
    <g>
      <path fill={light} d="M67 68L175 89L165 52L57 31Z" />
      {double && (
        <path fill={light} d="M57 31L165 52L160 34L52 13Z" stroke="none" />
      )}
      {wrap && (
        <>
          <path fill={light} d="M57 31L165 52L160 32L52 11Z" stroke="none" />
          <path fill={inside} d="M52 11L160 32L185 20L77 1Z" />
          <path fill={kraft} d="M52 11L160 32L170 47L62 26Z" />
        </>
      )}
      {(double || wrap) && (
        <path fill={light} d="M67 68L175 89L160 32L52 11Z" />
      )}
      <path fill={inside} d="M18 96L67 68L175 89L126 117Z" />
      <path fill={shadow} d="M126 117L175 89V105L126 133Z" />
      <path fill={kraft} d="M18 96L126 117V133L18 112Z" />
      <path
        fill={edge}
        d={
          full
            ? "M18 96L67 68L120 78L71 106Z M73 107L122 79L175 89L126 117Z"
            : air
              ? "M18 96L67 68L83 71L34 99Z M110 114L159 86L175 89L126 117Z"
              : "M18 96L67 68L91 73L42 101Z M102 112L151 84L175 89L126 117Z"
        }
      />
      {air && (
        <path
          fill={shadow}
          d="M34 99L83 71V81L43 101Z M110 114L159 86V96L118 116Z"
        />
      )}
      {!wrap && (
        <path
          fill={light}
          d={
            double
              ? "M18 96L67 68L175 89L126 117Z"
              : "M18 96L43 82L151 103L126 117Z"
          }
        />
      )}
      {wrap && <path fill={shadow} d="M18 96L126 117L126 133L18 112Z" />}
    </g>
  );
}
