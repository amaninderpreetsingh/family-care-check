// Suggestions for the place field. Mounted by PlaceField.astro, never server-rendered.
// The form around it stays a plain GET form: suggestions are links, and any text can be submitted.
import { use, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ComboBox, ComboBoxStateContext, I18nProvider, Input, ListBox, ListBoxItem, Popover } from 'react-aria-components';

const MIN_CHARS = 2;
const WAIT_MS = 200;
const KINDS = { city: 'City', zip: 'ZIP code', facility: 'Facility' };

interface Suggestion {
  id: string;
  kind: keyof typeof KINDS;
  label: string;
  href: string;
}

interface Props {
  id: string;
  name: string;
  labelId: string;
  defaultValue: string;
  /** Look up the starting text right away: someone was typing when this mounted. */
  suggestNow: boolean;
}

async function fetchSuggestions(q: string, signal: AbortSignal): Promise<Suggestion[]> {
  const response = await fetch(`/api/places/suggest?q=${encodeURIComponent(q)}`, { signal });
  if (!response.ok) throw new Error(`suggest: ${response.status}`);
  const { items } = (await response.json()) as { items: Omit<Suggestion, 'id'>[] };
  return items.map((item, i) => ({ ...item, id: `${i} ${item.href}` }));
}

/** React Aria opens the list while typing only if it already has items. Ours arrive later. */
function OpenWhenLoaded({ items }: { items: Suggestion[] }) {
  const state = use(ComboBoxStateContext);
  const latest = useRef(state);
  useEffect(() => {
    latest.current = state;
  });
  useEffect(() => {
    const combo = latest.current;
    if (items.length > 0 && combo?.isFocused && !combo.isOpen) combo.open(null, 'input');
  }, [items]);
  return null;
}

export default function PlaceCombo({ id, name, labelId, defaultValue, suggestNow }: Props) {
  const [items, setItems] = useState<Suggestion[]>([]);
  const [noMatches, setNoMatches] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController>(null);

  function suggest(text: string) {
    pending.current?.abort();
    // Never leave the old text's places up to be picked for the new text.
    setItems([]);
    setNoMatches(false);
    const q = text.trim();
    if (q.length < MIN_CHARS) return;
    const request = new AbortController();
    pending.current = request;
    setTimeout(async () => {
      if (request.signal.aborted) return;
      let found: Suggestion[] = [];
      let failed = false;
      try {
        found = await fetchSuggestions(q, request.signal);
      } catch {
        failed = true; // No suggestions; the form still works.
      }
      if (request.signal.aborted) return;
      setItems(found);
      setNoMatches(!failed && found.length === 0);
    }, WAIT_MS);
  }

  useEffect(() => {
    if (suggestNow) suggest(defaultValue);
    return () => pending.current?.abort();
    // Only on mount.
  }, []);

  function onKeyDownCapture(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') pending.current?.abort();
    // With the list open but nothing picked, React Aria would only close the list. Search instead.
    const field = input.current;
    if (
      e.key === 'Enter' &&
      field?.getAttribute('aria-expanded') === 'true' &&
      !field.hasAttribute('aria-activedescendant')
    ) {
      e.preventDefault();
      // Not requestSubmit(): Safari 15 doesn't have it.
      field.form?.querySelector<HTMLButtonElement>('[type=submit]')?.click();
    }
  }

  return (
    <I18nProvider locale="en-US">
      <div className="place-combo__field" onKeyDownCapture={onKeyDownCapture}>
        <ComboBox
          id={id}
          name={name}
          aria-labelledby={labelId}
          className="place-combo__field"
          allowsCustomValue
          items={items}
          defaultInputValue={defaultValue}
          onInputChange={suggest}
        >
          <Input ref={input} className="input" enterKeyHint="search" />
          <OpenWhenLoaded items={items} />
          <Popover className="place-combo__pop" placement="bottom start">
            <ListBox<Suggestion> className="place-combo__list">
              {(item) => (
                <ListBoxItem className="place-combo__item" href={item.href} textValue={item.label}>
                  <span>{item.label}</span> <span className="place-combo__kind">{KINDS[item.kind]}</span>
                </ListBoxItem>
              )}
            </ListBox>
          </Popover>
        </ComboBox>
        {/* React Aria announces the count when there are suggestions. */}
        <span className="sr-only" role="status">
          {noMatches && 'No suggestions. You can still search.'}
        </span>
      </div>
    </I18nProvider>
  );
}
