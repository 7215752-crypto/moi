"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { createPromotion } from "@/app/promotions/actions";

export type DishSuggestion = { name: string; ids: string[]; hint: string };

type Props = {
  units: { id: string; name: string }[];
  // Поиск блюд идёт на сервере: запрос лежит в ?q=, сюда приходят подсказки.
  // При смене ?q= компонент не пересоздаётся — введённое в форму сохраняется.
  query: string;
  suggestions: DishSuggestion[];
  searchError: string | null;
};

export function PromotionForm({ units, query, suggestions, searchError }: Props) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [mechanics, setMechanics] = useState("");
  const [startsOn, setStartsOn] = useState("");
  const [endsOn, setEndsOn] = useState("");
  const [unitIds, setUnitIds] = useState<string[]>([]);
  const [dishes, setDishes] = useState<{ name: string; ids: string[] }[]>([]);
  const [search, setSearch] = useState(query);
  const [error, setError] = useState<string | null>(null);
  const [isSearching, startSearch] = useTransition();
  const [isSaving, startSaving] = useTransition();

  const runSearch = () => {
    const text = search.trim();
    setError(null);
    startSearch(() => {
      router.replace(text ? `/promotions?q=${encodeURIComponent(text)}` : "/promotions", {
        scroll: false,
      });
    });
  };

  const toggleUnit = (unitId: string) => {
    setUnitIds((current) =>
      current.includes(unitId)
        ? current.filter((id) => id !== unitId)
        : [...current, unitId],
    );
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setError(null);

    if (unitIds.length === 0) {
      setError("Отметьте хотя бы один ресторан.");
      return;
    }
    if (dishes.length === 0 && search.trim()) {
      setError(
        "Вы искали блюдо, но не добавили ни одного: нажмите «Добавить» у подсказки или очистите поле поиска.",
      );
      return;
    }

    startSaving(async () => {
      const result = await createPromotion({
        name,
        mechanics,
        startsOn,
        endsOn,
        unitIds,
        dishes,
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.push(`/promotions/${result.id}`);
    });
  };

  return (
    <form className="promo-form" onSubmit={submit}>
      <label className="promo-field">
        Название
        <input
          className="form-input"
          type="text"
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={200}
          placeholder="Например: 2=1 на свиные рёбра по вторникам"
          required
        />
      </label>

      <label className="promo-field">
        Механика — своими словами
        <textarea
          className="form-input"
          value={mechanics}
          onChange={(event) => setMechanics(event.target.value)}
          maxLength={4000}
          rows={3}
          placeholder="Что получает гость, в какие дни и часы, как пробивается на кассе"
        />
      </label>

      <div className="promo-row">
        <label className="promo-field">
          С какого дня
          <input
            className="form-input"
            type="date"
            value={startsOn}
            onChange={(event) => setStartsOn(event.target.value)}
            required
          />
        </label>
        <label className="promo-field">
          По какой день
          <input
            className="form-input"
            type="date"
            value={endsOn}
            min={startsOn || undefined}
            onChange={(event) => setEndsOn(event.target.value)}
            required
          />
        </label>
      </div>

      <div className="promo-field">
        Рестораны
        <div className="promo-checks">
          {units.map((unit) => (
            <label key={unit.id}>
              <input
                type="checkbox"
                checked={unitIds.includes(unit.id)}
                onChange={() => toggleUnit(unit.id)}
              />
              {unit.name}
            </label>
          ))}
        </div>
      </div>

      <div className="promo-field">
        Блюда акции
        {dishes.length > 0 && (
          <div className="promo-checks">
            {dishes.map((dish) => (
              <button
                key={dish.name}
                type="button"
                className="chip active"
                title="Убрать из акции"
                onClick={() =>
                  setDishes((current) => current.filter((item) => item.name !== dish.name))
                }
              >
                {dish.name} ×
              </button>
            ))}
          </div>
        )}
        <div className="promo-row">
          <input
            className="form-input promo-search"
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              // Enter в поиске ищет блюдо, а не создаёт акцию.
              if (event.key === "Enter") {
                event.preventDefault();
                runSearch();
              }
            }}
            placeholder="Часть названия блюда"
            aria-label="Поиск блюда"
          />
          <button type="button" className="action-button" onClick={runSearch} disabled={isSearching}>
            {isSearching ? "Ищем…" : "Найти блюдо"}
          </button>
        </div>

        {searchError && <div className="notice error">{searchError}</div>}

        {query && !searchError && suggestions.length === 0 && !isSearching && (
          <small>По запросу «{query}» блюд в продажах не найдено.</small>
        )}

        {suggestions.length > 0 && (
          <div className="promo-suggestions">
            {suggestions.map((suggestion) => {
              const added = dishes.some((dish) =>
                dish.ids.some((id) => suggestion.ids.includes(id)),
              );
              return (
                <div key={suggestion.ids[0]} className="plain-row">
                  <span>
                    <strong>{suggestion.name}</strong>
                    <small>{suggestion.hint}</small>
                  </span>
                  <button
                    type="button"
                    className="action-button"
                    disabled={added}
                    onClick={() =>
                      setDishes((current) => [
                        ...current,
                        { name: suggestion.name, ids: suggestion.ids },
                      ])
                    }
                  >
                    {added ? "Добавлено" : "Добавить"}
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <small>
          Акция на всё меню? Блюда можно не выбирать — карточка покажет только общую выручку
          ресторанов.
        </small>
      </div>

      {error && <div className="notice error">{error}</div>}

      <div>
        <button type="submit" className="action-button primary" disabled={isSaving}>
          {isSaving ? "Создаём…" : "Создать акцию"}
        </button>
      </div>
    </form>
  );
}
