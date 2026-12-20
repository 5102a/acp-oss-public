import React, { useEffect, useMemo, useState } from 'react';
import { formatApiError, listTemplateCases, saveTemplateCases } from './api.ts';
import { TemplateGallery } from './TemplateGallery.tsx';
import { TemplateManagementModal } from './TemplateManagementModal.tsx';
import { TEMPLATES, type CanvasTemplate } from './templates/index.ts';
import { visibleTemplates } from './templates/local-gpu-templates.ts';

export interface TemplateToolsProps {
  active: boolean;
  galleryOpen: boolean;
  managementOpen: boolean;
  inline: boolean;
  localGpuEnabled: boolean;
  onUse: (template: CanvasTemplate) => void | Promise<void>;
  onCloseGallery: () => void;
  onOpenManagement: () => void;
  onCloseManagement: () => void;
  onStatus: (message: string) => void;
}

export function TemplateTools(props: TemplateToolsProps) {
  const [customTemplates, setCustomTemplates] = useState<CanvasTemplate[]>(TEMPLATES);
  useEffect(() => {
    if (!props.active) return;
    let active = true;
    void listTemplateCases().then(cases => {
      if (!active) return;
      setCustomTemplates(current => current.map(template => ({
        ...template,
        case_images: Array.isArray(cases[template.id]) ? cases[template.id] : template.case_images,
      })));
    }).catch(error => {
      if (active) props.onStatus('模板案例图读取失败：' + formatApiError(error));
    });
    return () => { active = false; };
  }, [props.active, props.onStatus]);
  const galleryTemplates = useMemo(() => visibleTemplates(customTemplates, props.localGpuEnabled), [customTemplates, props.localGpuEnabled]);
  return <>
    <TemplateGallery open={props.active && props.galleryOpen} templates={galleryTemplates} inline={props.inline}
      onUse={props.onUse} onClose={props.onCloseGallery} onManageTemplates={props.onOpenManagement} />
    <TemplateManagementModal open={props.active && props.managementOpen} templates={customTemplates} onClose={props.onCloseManagement}
      onSaveTemplateCases={async (templateId, caseImages) => {
        await saveTemplateCases(templateId, caseImages);
        setCustomTemplates(previous => previous.map(template => template.id === templateId ? { ...template, case_images: caseImages } : template));
        props.onStatus('已保存模板案例图配置');
      }} />
  </>;
}
