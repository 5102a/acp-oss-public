import React, { useState } from "react";
import type { CanvasTemplate } from "./templates/index.ts";
import { Alert, Button, Dialog, Field, Select, Textarea } from "./design-system/index.ts";
import "./template-gallery.css";

export interface TemplateManagementModalProps {
  open: boolean;
  templates: CanvasTemplate[];
  onClose: () => void;
  onSaveTemplateCases: (templateId: string, caseImages: string[]) => Promise<void>;
}

function casesText(template: CanvasTemplate | undefined): string {
  return (template?.case_images || [])
    .map((src) => {
      if (typeof src === "string") return src;
      return src.url || src.thumb_url || src.material_id || "";
    })
    .filter(Boolean)
    .join("\n");
}

export const TemplateManagementModal: React.FC<TemplateManagementModalProps> = ({
  open,
  templates,
  onClose,
  onSaveTemplateCases,
}) => {
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(
    templates[0]?.id || ""
  );
  const selectedTemplate = templates.find((t) => t.id === selectedTemplateId) || templates[0];

  const [caseImagesInput, setCaseImagesInput] = useState<string>(casesText(selectedTemplate));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // When selection changes, sync input text
  const handleSelectTemplate = (tplId: string) => {
    setSelectedTemplateId(tplId);
    setCaseImagesInput(casesText(templates.find((t) => t.id === tplId)));
  };

  const handleSave = async () => {
    if (!selectedTemplate) return;
    const lines = caseImagesInput
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    setSaving(true);
    setSaveError(null);
    try {
      await onSaveTemplateCases(selectedTemplate.id, lines);
      onClose();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      title="模板管理 · 案例图配置"
      onClose={onClose}
      footer={<>
        <Button onClick={onClose}>取消</Button>
        <Button variant="primary" busy={saving} onClick={() => void handleSave()}>
          {saving ? "保存中…" : "保存案例图"}
        </Button>
      </>}
    >
      <div className="tg-manage-body">
        <Field label="选择模板">
          <Select value={selectedTemplateId} onValueChange={(e) => handleSelectTemplate(e)}>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.title} ({t.badge})
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="生成案例图（每行一个 URL / mat_ / asset_ ID）"
          hint="与引用胶囊保持相同规则，支持绝对/相对图片链接或素材 ID。保存后将在模板市场卡上渲染 3 图案例缩略条。"
        >
          <Textarea
            className="tg-manage-cases"
            rows={6}
            value={caseImagesInput}
            onChange={(e) => setCaseImagesInput(e.target.value)}
            placeholder={"https://example.com/demo1.jpg\nmat_abc123"}
          />
        </Field>
        {saveError && <Alert tone="danger">{saveError}</Alert>}
      </div>
    </Dialog>
  );
};
export default TemplateManagementModal;
