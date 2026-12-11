"use client";

import { startTransition, useActionState, useState } from "react";
import { publishNews } from "@/app/dashboard/actions";
import { newsTones, type NewsRestaurant } from "@/lib/news";

export function NewsForm({ restaurants }: { restaurants: NewsRestaurant[] }) {
  const [open, setOpen] = useState(false);

  return open
    ? <NewsFields restaurants={restaurants} close={() => setOpen(false)} />
    : (
      <button className="action-button" type="button" onClick={() => setOpen(true)}>
        + Новость
      </button>
    );
}

function NewsFields({ restaurants, close }: {
  restaurants: NewsRestaurant[];
  close: () => void;
}) {
  const [error, submit, pending] = useActionState(
    async (previous: string | null, form: FormData) => {
      const message = await publishNews(previous, form);
      if (!message) close();
      return message;
    },
    null,
  );

  return (
    <form className="news-form" onSubmit={(event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      startTransition(() => submit(form));
    }}>
      <label>
        Заголовок
        <input name="title" className="form-input" required autoFocus />
      </label>
      <label>
        Текст
        <textarea name="body" className="form-input" rows={3} />
      </label>
      <label>
        Ресторан
        <select name="restaurant" className="form-input">
          <option value="">Вся сеть</option>
          {restaurants.map(({ id, name }) => (
            <option value={id} key={id}>{name}</option>
          ))}
        </select>
      </label>
      <label>
        Тон
        <select name="severity" className="form-input" defaultValue="info">
          {Object.entries(newsTones).map(([value, name]) => (
            <option value={value} key={value}>{name}</option>
          ))}
        </select>
      </label>
      {error && <p className="notice error" role="alert">{error}</p>}
      <div className="news-form-buttons">
        <button className="action-button primary" disabled={pending}>
          {pending ? "Публикуем…" : "Опубликовать"}
        </button>
        <button className="action-button" type="button" onClick={close} disabled={pending}>
          Отмена
        </button>
      </div>
    </form>
  );
}
