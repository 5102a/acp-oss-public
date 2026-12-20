import { z } from "zod";
import { runACPTool } from "@acp/runtime/acp-tools";
import { PlatformError } from "@acp/contract";
import { renderMVExcerpt } from '@acp/runtime/media-tools';
import { exportProductionPackage, prepareAudioBundle, renderPromoVideo, validateAudioBundle, validateMVDirection, validateReferenceVideo, verifyProductionPackage } from "@acp/runtime/production-media";

/** Offline media preparation/validation only: no service startup, uploads or paid tasks. */
export async function runProductionMediaCLI(command: string | undefined, input: unknown, flags: Record<string, string | boolean>): Promise<unknown> {
  const value = (key: string): string => {
    const result = flags[key];
    if (typeof result !== "string" || !result) throw new PlatformError("VALIDATION_FAILED", `缺少--${key}`, "acp production-media <命令> --input-file <JSON> --job-root <目录> [--out <相对目录>]", 400);
    return result;
  };
  try {
    switch (command) {
      case "mv-excerpt-render": return await renderMVExcerpt(value("job-root"),input,value("out"));
      case "promo-render": return await renderPromoVideo(value("job-root"),input,value("out"));
      case "check-prompt": case "motion-backend": case "motion-contract": case "motion-geometry": case "motion-duration-plan": return await runACPTool(command, input);
      case "motion-preprocess": case "motion-finalize-audio": return await runACPTool(command,input,value("job-root"));
      case "preflight": case "probe": case "frames": case "contact": case "verify-frames": return await runACPTool(command, input, value("job-root"));
      case "validate-reference": return validateReferenceVideo(value("job-root"), input);
      case "validate-mv": return validateMVDirection(input);
      case "prepare-audio": return await prepareAudioBundle(value("job-root"), input, value("out"));
      case "validate-audio": return validateAudioBundle(value("job-root"), input);
      case "export-package": return exportProductionPackage(value("job-root"), input, value("out"));
      case "verify-package": return verifyProductionPackage(value("job-root"));
      default: throw new PlatformError("VALIDATION_FAILED", "未知production-media命令", "选择validate-reference|validate-mv|prepare-audio|validate-audio|export-package|verify-package。", 400);
    }
  } catch (error) {
    if (error instanceof z.ZodError) throw new PlatformError("VALIDATION_FAILED", error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("；"), "按制作契约修正JSON。", 422);
    if (error instanceof PlatformError) throw error;
    throw new PlatformError("VALIDATION_FAILED", `本地制作工具失败：${error instanceof Error ? error.message : String(error)}`, "核对文件、输出目录和FFmpeg；本工具未提交推理。", 422);
  }
}
