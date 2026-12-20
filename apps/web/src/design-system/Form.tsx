import React, { createContext, useContext, useId } from "react";
import { Input as BaseInput } from "@base-ui/react/input";
import { Select as BaseSelect } from "@base-ui/react/select";
import { Checkbox as BaseCheckbox } from "@base-ui/react/checkbox";
import { Radio as BaseRadio } from "@base-ui/react/radio";
import { RadioGroup as BaseRadioGroup } from "@base-ui/react/radio-group";
import { Switch as BaseSwitch } from "@base-ui/react/switch";
import { UiIcon } from "../UiIcon.tsx";
import { cx, joinIds } from "./cx.ts";

interface FieldContextValue { id: string; describedBy: string | undefined; invalid: boolean; required: boolean }
const FieldContext = createContext<FieldContextValue | null>(null);

export interface FieldProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "style" | "children"> {
  label: React.ReactNode;
  /** Help text under the control. */
  hint?: React.ReactNode;
  /** Error text under the control (fail colour); marks the control invalid and describes it. */
  error?: React.ReactNode;
  required?: boolean;
  /** Fix the control id; otherwise one is generated. */
  controlId?: string;
  children: React.ReactNode;
}

/** Label above, control, hint/error below. Input, Textarea and Select inside pick up the id, aria-describedby and aria-invalid. */
export function Field({ label, hint, error, required = false, controlId, className, children, ...rest }: FieldProps): JSX.Element {
  const generated = useId();
  const id = controlId ?? `ds-field-${generated}`;
  const hintId = `${id}-hint`, errorId = `${id}-error`;
  const hasError = error != null && error !== false && error !== "";
  const hasHint = hint != null && hint !== false && hint !== "";
  const value: FieldContextValue = { id, describedBy: joinIds(hasHint && hintId, hasError && errorId), invalid: hasError, required };
  return (
    <FieldContext.Provider value={value}>
      <div {...rest} className={cx("ds-field", className)}>
        <label className="ds-label" htmlFor={id}>{label}{required && <span className="ds-required" aria-hidden="true">*</span>}</label>
        {children}
        {hasHint && <p className="ds-hint" id={hintId}>{hint}</p>}
        {hasError && <p className="ds-error" id={errorId} role="alert">{error}</p>}
      </div>
    </FieldContext.Provider>
  );
}

type ControlAria = { id?: string; "aria-describedby"?: string; "aria-invalid"?: React.AriaAttributes["aria-invalid"]; required?: boolean };

/** What a control takes from the surrounding Field (explicit props win). */
function useFieldControl<P extends ControlAria>(props: P) {
  const field = useContext(FieldContext);
  return {
    id: props.id ?? field?.id,
    "aria-describedby": joinIds(props["aria-describedby"], field?.describedBy),
    "aria-invalid": props["aria-invalid"] ?? (field?.invalid ? true : undefined),
    required: props.required ?? (field?.required || undefined),
  };
}

export type InputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, "style">;

export const Input = React.forwardRef<HTMLInputElement, InputProps>(function Input({ className, ...props }, ref) {
  const control = useFieldControl(props);
  return <BaseInput {...props} {...control} ref={ref} className={cx("ds-input", className)} />;
});

export type TextareaProps = Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, "style">;

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea({ className, ...props }, ref) {
  const control = useFieldControl(props);
  return <textarea {...props} {...control} ref={ref} className={cx("ds-textarea", className)} />;
});

export interface SelectProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "style" | "onChange" | "value" | "defaultValue"> {
  value?: string | number;
  defaultValue?: string | number;
  onValueChange?: (value: string) => void;
  required?: boolean;
  readOnly?: boolean;
  autoComplete?: string;
  wrapperClassName?: string;
}

interface SelectOption { value: string; label: React.ReactNode; disabled?: boolean; group?: string }
function selectOptions(children: React.ReactNode, group?: string): SelectOption[] {
  return React.Children.toArray(children).flatMap(child => {
    if (!React.isValidElement<{ value?: string | number; children?: React.ReactNode; label?: string; disabled?: boolean }>(child)) return [];
    if (child.type === "option") return [{ value: String(child.props.value ?? child.props.children ?? ""), label: child.props.children, disabled: child.props.disabled, group }];
    return selectOptions(child.props.children, child.type === "optgroup" ? child.props.label : group);
  });
}

export const Select = React.forwardRef<HTMLButtonElement, SelectProps>(function Select({ className, wrapperClassName, children, value, defaultValue, onValueChange, name, form, required, disabled, readOnly, autoComplete, ...props }, ref) {
  const control = useFieldControl({ ...props, required });
  const options = selectOptions(children);
  const { required: fieldRequired, ...aria } = control;
  return <div className={cx("ds-select-wrap", wrapperClassName)}>
    <BaseSelect.Root<string> value={value === undefined ? undefined : String(value)} defaultValue={defaultValue === undefined ? options[0]?.value : String(defaultValue)} onValueChange={next => { if (next !== null) onValueChange?.(next); }} items={options} name={name} form={form} required={fieldRequired} disabled={disabled} readOnly={readOnly} autoComplete={autoComplete}>
      <BaseSelect.Trigger {...props} {...aria} ref={ref} className={cx("ds-select", className)}><BaseSelect.Value /><BaseSelect.Icon className="ds-select-caret"><UiIcon name="chevronDown" size={16} /></BaseSelect.Icon></BaseSelect.Trigger>
      <BaseSelect.Portal><BaseSelect.Positioner className="ds-popup-positioner" sideOffset={6} alignItemWithTrigger={false}><BaseSelect.Popup className="ds-select-popup"><BaseSelect.List>
        {options.map((option, index) => <React.Fragment key={option.value}>
          {option.group && option.group !== options[index - 1]?.group && <div className="ds-select-group">{option.group}</div>}
          <BaseSelect.Item value={option.value} disabled={option.disabled} className="ds-select-option"><BaseSelect.ItemText>{option.label}</BaseSelect.ItemText><BaseSelect.ItemIndicator><UiIcon name="check" size={14} /></BaseSelect.ItemIndicator></BaseSelect.Item>
        </React.Fragment>)}
      </BaseSelect.List></BaseSelect.Popup></BaseSelect.Positioner></BaseSelect.Portal>
    </BaseSelect.Root>
  </div>;
});

export interface ChoiceProps extends Omit<BaseCheckbox.Root.Props, "style" | "className" | "children" | "render" | "nativeButton"> {
  label: React.ReactNode;
  className?: string;
}

export const Checkbox = React.forwardRef<HTMLInputElement, ChoiceProps>(function Checkbox({ label, className, ...props }, ref) {
  const control = useFieldControl(props);
  return <label className={cx("ds-check", className)}><BaseCheckbox.Root {...props} {...control} inputRef={ref} className="ds-check-box"><BaseCheckbox.Indicator><UiIcon name="check" size={14} /></BaseCheckbox.Indicator></BaseCheckbox.Root><span className="ds-check-label">{label}</span></label>;
});

export const RadioGroup = BaseRadioGroup;
export interface RadioProps extends Omit<BaseRadio.Root.Props, "style" | "className" | "children" | "render" | "nativeButton"> { label: React.ReactNode; className?: string }
export const Radio = React.forwardRef<HTMLInputElement, RadioProps>(function Radio({ label, className, ...props }, ref) {
  return <label className={cx("ds-radio", className)}><BaseRadio.Root {...props} inputRef={ref} className="ds-radio-box"><BaseRadio.Indicator className="ds-radio-indicator" /></BaseRadio.Root><span className="ds-radio-label">{label}</span></label>;
});

export interface SwitchProps extends Omit<BaseSwitch.Root.Props, "style" | "className" | "children" | "render" | "nativeButton"> { label: React.ReactNode; className?: string }
export const Switch = React.forwardRef<HTMLInputElement, SwitchProps>(function Switch({ label, className, ...props }, ref) {
  return <label className={cx("ds-switch", className)}><BaseSwitch.Root {...props} inputRef={ref} className="ds-switch-track"><BaseSwitch.Thumb className="ds-switch-knob" /></BaseSwitch.Root><span className="ds-switch-label">{label}</span></label>;
});
