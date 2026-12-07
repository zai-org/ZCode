import { EyeIcon, EyeOffIcon } from "lucide-react";
import { TID_MODEL_PROVIDER_API_KEY_INPUT } from "@zcode/shared/test-ids";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { TECHNICAL_INPUT_ATTRIBUTES } from "@/lib/technicalInputAttributes.js";

export function ApiKeyInput({
  value,
  visible,
  readOnly,
  onChange,
  onBlur,
  onKeyDown,
  onCompositionStart,
  onCompositionEnd,
  onToggleVisibility,
}: {
  value: string;
  visible: boolean;
  readOnly?: boolean;
  onChange: (value: string) => void;
  onBlur: () => void;
  onKeyDown?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
  onToggleVisibility: () => void;
}) {
  const { intl } = useZCodeIntl();

  return (
    <div className="relative">
      <Input
        {...TECHNICAL_INPUT_ATTRIBUTES}
        type={visible && !readOnly ? "text" : "password"}
        size="lg"
        data-testid={TID_MODEL_PROVIDER_API_KEY_INPUT}
        // Bug 原因：固定高度的单行 input，Chromium 会把内部编辑节点的 line-height 重置为 normal
        // 并按它裁剪文字。Windows 125% 缩放下 YaHei UI 17.5px 的 descent 取整后放不下 "_"，
        // 明文 Key 的下划线看起来像空格。修复：只用最小高度，让输入框自身行高生效，外观仍是 36px。
        // 规格：docs/settings-model-provider-api-key-input.md
        className="pr-10 h-auto min-h-9"
        placeholder={intl.formatMessage({
          id: "settings.modelProvider.apiKeyPlaceholder",
        })}
        value={value}
        readOnly={readOnly}
        disabled={readOnly}
        onChange={(event) => {
          if (!readOnly) {
            onChange(event.target.value);
          }
        }}
        onBlur={readOnly ? undefined : onBlur}
        onKeyDown={readOnly ? undefined : onKeyDown}
        onCompositionStart={readOnly ? undefined : onCompositionStart}
        onCompositionEnd={readOnly ? undefined : onCompositionEnd}
      />
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        disabled={readOnly}
        className="absolute top-1/2 right-1.5 -translate-y-1/2"
        onClick={onToggleVisibility}
      >
        {visible ? <EyeOffIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
      </Button>
    </div>
  );
}
