"use client";

import type { ReactNode } from "react";
import { useFormStatus } from "react-dom";

// Кнопка отправки формы с server action: пока идёт запрос, недоступна,
// чтобы двойной клик не отправил форму дважды.
export function PendingButton({
  children,
  pendingLabel,
  className,
}: {
  children: ReactNode;
  pendingLabel: string;
  className: string;
}) {
  const { pending } = useFormStatus();

  return (
    <button type="submit" className={className} disabled={pending}>
      {pending ? pendingLabel : children}
    </button>
  );
}
