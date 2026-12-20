import { UiIcon } from "../../UiIcon.tsx";
import { materialPosterUrl, type SubjectView } from "../../api.ts";
import { Stack, ContentCard, CardGrid, Inline, Button, EmptyState, Loading, MediaFrame, Page, PageHeader, Pagination, StatusChip, Tabs, usePagedItems } from "../../design-system/index.ts";

export type SubjectFilterKey = "all" | "person" | "animal" | "object";

export function SubjectsLibrary({ subjects, filteredSubjects, subjectFilter, setSubjectFilter, openCreateSubjectDrawer, openEditSubjectDrawer, onPlaceSubject, isLoadingSubjects, showDeleted = false, onToggleDeleted, onRestore }: {
  subjects: SubjectView[]; filteredSubjects: SubjectView[]; subjectFilter: SubjectFilterKey;
  setSubjectFilter: (value: SubjectFilterKey) => void; openCreateSubjectDrawer: () => void;
  openEditSubjectDrawer: (subject: SubjectView) => void; onPlaceSubject?: (subject: SubjectView) => void; isLoadingSubjects: boolean;
  showDeleted?: boolean; onToggleDeleted?: () => void; onRestore?: (subject: SubjectView) => void;
}): JSX.Element {
  const paged = usePagedItems(filteredSubjects, `${subjectFilter}:${showDeleted}`);
  const filters: Array<{ value: SubjectFilterKey; label: string; count: number }> = [
    { value: "all", label: "全部", count: subjects.length },
    { value: "person", label: "人物", count: subjects.filter((s) => s.kind === "person").length },
    { value: "animal", label: "动物", count: subjects.filter((s) => s.kind === "animal").length },
    { value: "object", label: "物品", count: subjects.filter((s) => s.kind === "object").length },
  ];
  return (
    <Page className="subjects-library"><Stack>
      <PageHeader
        title="主体资产库"
        actions={<>
          <Button onClick={onToggleDeleted} aria-pressed={showDeleted}>{showDeleted ? '返回主体库' : '已删除的主体'}</Button>
          {!showDeleted && <Button variant="primary" icon="plus" onClick={openCreateSubjectDrawer}>新建主体</Button>}
        </>}
      />
      <Tabs aria-label="主体类型" className="assets-filters" items={filters} value={subjectFilter} onChange={(value) => setSubjectFilter(value as SubjectFilterKey)} />

      {/* 主体卡片墙 */}
      <CardGrid className="assets-grid">
        {paged.items.map((s) => {
          const kindText = s.kind === "person" ? "人物" : s.kind === "animal" ? "动物" : "物品";
          const refCount = s.material_ids?.length ?? 0;

          return (
            <ContentCard key={s.subject_id} className={`subjects-card${showDeleted ? "" : " is-openable"}`} onClick={() => { if (!showDeleted) openEditSubjectDrawer(s); }} title={<>{s.name}</>} media={<MediaFrame variant="print">
                {s.cover_material_id ? (
                  <img
                    loading="lazy" decoding="async"
                    src={materialPosterUrl(s.cover_material_id)}
                    alt={s.name}
                    onError={(e) => {
                      (e.currentTarget as HTMLImageElement).style.display = "none";
                    }}
                  />
                ) : (
                  <div className="assets-placeholder">
                    <UiIcon name={s.kind === "person" ? "user" : s.kind === "animal" ? "pawPrint" : "box"} size={22} />
                  </div>
                )}
              </MediaFrame>} actions={<Inline onClick={event => event.stopPropagation()}>
                  {showDeleted ? <Button size="sm" variant="primary" onClick={event => { event.stopPropagation(); onRestore?.(s); }}>恢复主体</Button> : <>
                  <Button size="sm" onClick={event => { event.stopPropagation(); openEditSubjectDrawer(s); }}>查看与编辑</Button>
                  <Button
                    size="sm"
                    icon="plus"
                    onClick={(e) => {
                      e.stopPropagation();
                      onPlaceSubject?.(s);
                    }}
                    title="将主体作为造型 Agent 放入画布"
                  >
                    放入画布
                  </Button>
                  </>}
                </Inline>}>

                <Inline className="assets-meta">
                  <StatusChip>{kindText}</StatusChip>
                  {refCount > 0 && <span className="ds-hint">{refCount} 张参考图</span>}
                </Inline>

                <div className="subjects-desc ds-hint">
                  {s.description || "暂无详细描述"}
                </div>
                <Inline className="assets-meta">
                  {(s.traits || []).slice(0, 4).map((t, idx) => (
                    <StatusChip key={idx}>#{t}</StatusChip>
                  ))}
                  {(s.traits || []).length > 4 && (
                    <StatusChip>+{s.traits.length - 4}</StatusChip>
                  )}
                </Inline>


</ContentCard>
          );
        })}
      </CardGrid>
      <Pagination {...paged} label="主体分页" />

      {isLoadingSubjects && filteredSubjects.length === 0 && <Loading block label="正在读取主体…" />}
      {filteredSubjects.length === 0 && !isLoadingSubjects && (
        <EmptyState
          title="暂无主体资产"
          hint={showDeleted ? '没有已删除的主体。' : '点击右上角「新建主体」建立角色或道具档案，供外部 Agent 创作时引用。'}
        />
      )}
    </Stack></Page>
  );
}
