export function OrderArtworkSideSelect({ side, files, value, disabled, onSelect, testId }: {
  side: "Front" | "Back";
  files: { id: string; label: string }[];
  value: string;
  disabled: boolean;
  onSelect: (id: string) => void;
  testId?: string;
}) {
  return (
    <label className="block min-w-0 text-xs text-muted-foreground">
      {side} artwork
      <select
        className="mt-1 h-8 w-full min-w-0 truncate rounded-md border bg-background px-2 text-xs text-foreground"
        disabled={disabled}
        value={value}
        onChange={(event) => { if (event.target.value) onSelect(event.target.value); }}
        data-testid={testId}
      >
        <option value="">{side} artwork not assigned</option>
        {files.map((file) => <option key={file.id} value={file.id}>{file.label}</option>)}
      </select>
    </label>
  );
}
