// Логотип MOI Group: кот-шеф в высокой токе за рулём трактора ДТ-20.
// Палитра «Солнечный» (выбор владельца, 10.12.2026): зелёный корпус,
// жёлтые диски, рыжий кот. Цвета фиксированные — логотип одинаков в обеих
// темах (подобраны так, чтобы читаться и на светлом, и на тёмном фоне).
// Исходные эскизы: scratchpad tractor-cat-v4/v5 (срисовано с фото ДТ-20).

type LogoDt20Props = {
  height?: number;
};

export function LogoDt20({ height = 46 }: LogoDt20Props) {
  const width = Math.round((height * 118) / 112);
  return (
    <svg
      width={width}
      height={height}
      viewBox="0 -10 118 112"
      role="img"
      aria-label="MOI Group — кот-шеф на тракторе ДТ-20"
    >
      <circle cx="82" cy="70" r="24" fill="#1c2024" />
      <g stroke="#363d46" strokeWidth="2.2" strokeLinecap="round">
        {[15, 51, 87, 123, 159, 195, 231, 267, 303, 339].map((a) => (
          <path key={a} d="M82 48.5 L82 54.5" transform={`rotate(${a} 82 70)`} />
        ))}
      </g>
      <circle cx="82" cy="70" r="15" fill="#f3c230" />
      <circle cx="82" cy="70" r="15" fill="none" stroke="#8a6410" strokeWidth="1" />
      <circle cx="82" cy="70" r="8.6" fill="none" stroke="#8a6410" strokeWidth=".9" opacity=".7" />
      <g fill="#8a6410">
        <circle cx="82" cy="59.6" r="1.1" />
        <circle cx="91" cy="64.8" r="1.1" />
        <circle cx="91" cy="75.2" r="1.1" />
        <circle cx="82" cy="80.4" r="1.1" />
        <circle cx="73" cy="75.2" r="1.1" />
        <circle cx="73" cy="64.8" r="1.1" />
      </g>
      <rect x="79.4" y="67.4" width="5.2" height="5.2" rx="1" fill="#8a6410" transform="rotate(45 82 70)" />
      <path d="M56 44.5 L92 44.5 Q102 44.5 102.5 56 L102.5 64 L98 64 L98 57 Q97.6 49 89 48.8 L56 48.8 Z" fill="#379144" />
      <rect x="46" y="58" width="26" height="15" fill="#379144" />
      <path d="M52 73 Q52 77 57 77 Q62 77 62 73 Z" fill="#1e5a28" />
      <rect x="34" y="50" width="24" height="24" rx="1.5" fill="#1e5a28" />
      <rect x="37" y="54" width="7" height="10" rx="1" fill="#131518" />
      <rect x="47" y="53" width="8" height="6" rx="1" fill="#131518" />
      <rect x="46" y="62" width="10" height="8" rx="1" fill="#379144" />
      <path d="M37 70 Q34 72 34.5 77" stroke="#131518" strokeWidth="2.6" fill="none" strokeLinecap="round" />
      <path d="M9 52 Q9 40.5 20 40.5 L44 40.5 L44 73 L13.5 73 Q9 73 9 66.5 Z" fill="#379144" />
      <path d="M13 50.5 H18.5 M34.5 50.5 H40" stroke="#f3c230" strokeWidth="1.6" strokeLinecap="round" />
      <text
        x="20"
        y="52.6"
        fontFamily="Arial, Helvetica, sans-serif"
        fontWeight="700"
        fontSize="5.6"
        fill="#f3c230"
        letterSpacing=".3"
      >
        ДТ-20
      </text>
      <rect x="45" y="26" width="7.4" height="16" rx="2.2" fill="#131518" />
      <rect x="47.8" y="22.8" width="1.8" height="3.6" fill="#131518" />
      <ellipse cx="48.7" cy="22.2" rx="5.4" ry="2.3" fill="#131518" />
      <rect x="55.4" y="34" width="3.8" height="7" rx="1.2" fill="#131518" />
      <ellipse cx="57.3" cy="33.6" rx="2.6" ry="1.2" fill="#131518" />
      <path d="M56.5 36 L54.6 28.6" stroke="#131518" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="54" cy="26.4" r="3.1" fill="#131518" />
      <circle cx="52.6" cy="26.4" r="1.5" fill="#ffffff" />
      <path d="M58 48 L64.6 29.6" stroke="#1e5a28" strokeWidth="2.4" strokeLinecap="round" />
      <ellipse
        cx="65.5"
        cy="27.6"
        rx="8.2"
        ry="2.3"
        fill="none"
        stroke="#1e5a28"
        strokeWidth="2"
        transform="rotate(-7 65.5 27.6)"
      />
      <rect x="62" y="38.6" width="16" height="5.6" rx="2.2" fill="#4a3827" />
      <rect x="76.4" y="24.5" width="4.6" height="16.5" rx="2.2" fill="#4a3827" transform="rotate(7 78.7 32.7)" />
      <path d="M44 69 L26 80" stroke="#1e5a28" strokeWidth="3.2" strokeLinecap="round" />
      <path d="M50 73.5 L27 84" stroke="#1e5a28" strokeWidth="1.5" strokeLinecap="round" opacity=".8" />
      <circle cx="24" cy="83" r="12" fill="#1c2024" />
      <circle cx="24" cy="83" r="6.6" fill="#f3c230" />
      <circle cx="24" cy="83" r="6.6" fill="none" stroke="#8a6410" strokeWidth=".9" />
      <g fill="#8a6410">
        <circle cx="24" cy="79.4" r=".8" />
        <circle cx="27.4" cy="81.6" r=".8" />
        <circle cx="26.2" cy="86" r=".8" />
        <circle cx="21.8" cy="86" r=".8" />
        <circle cx="20.6" cy="81.6" r=".8" />
      </g>
      <circle cx="24" cy="83" r="2.3" fill="#8a6410" />
      <path d="M74 40 Q82.5 38 81.5 29.5" stroke="#e8923f" strokeWidth="3.4" fill="none" strokeLinecap="round" />
      <path d="M58.6 26.5 Q56.6 42 65 43.2 Q73.6 44.2 74.8 36 L74.8 30 Q69 23 58.6 26.5 Z" fill="#e8923f" />
      <path d="M60.5 33 Q61.8 30 62.8 28.8" stroke="#e8923f" strokeWidth="3" fill="none" strokeLinecap="round" />
      <path d="M69.5 33 Q68.2 30 67.2 28.8" stroke="#e8923f" strokeWidth="3" fill="none" strokeLinecap="round" />
      <circle cx="64" cy="17" r="8" fill="#e8923f" />
      <path d="M57.3 12.6 L55.8 6 L61.4 9.4 Z" fill="#e8923f" />
      <path d="M70.7 12.6 L72.2 6 L66.6 9.4 Z" fill="#e8923f" />
      <path
        d="M58.2 8.8 Q55.4 -5 59.4 -7.4 Q60.6 -9.6 62.3 -8.7 Q63.9 -10.3 65.5 -8.7 Q67.2 -9.6 68.4 -7.4 Q72.4 -5 69.6 8.9 Q63.9 6.8 58.2 8.8 Z"
        fill="#ffffff"
      />
      <rect x="57.4" y="7.6" width="13.4" height="3.4" rx="1.7" fill="#ffffff" stroke="#c6cbd1" strokeWidth=".8" />
      <path d="M61.6 6.4 Q61 -1 62.4 -5.4" stroke="#c6cbd1" strokeWidth=".9" fill="none" opacity=".85" />
      <path d="M66.4 6.4 Q67 -1 65.8 -5.4" stroke="#c6cbd1" strokeWidth=".9" fill="none" opacity=".85" />
      <circle cx="61" cy="16.2" r="1.6" fill="#2b2420" />
      <circle cx="67" cy="16.2" r="1.6" fill="#2b2420" />
      <circle cx="61.55" cy="15.7" r=".5" fill="#ffffff" />
      <circle cx="67.55" cy="15.7" r=".5" fill="#ffffff" />
      <path d="M63 19.6 L65 19.6 L64 21.2 Z" fill="#2b2420" />
      <path
        d="M56.5 17 L51.5 16 M56.5 19.2 L52 20.4 M71.5 17 L76.5 16 M71.5 19.2 L76 20.4"
        stroke="#b06a24"
        strokeWidth="1.1"
        strokeLinecap="round"
      />
    </svg>
  );
}
