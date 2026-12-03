import { LOCAL_SERVICE_API_VERSION, type FollowingSyncStatus, type ServerSettings } from "@fast-social/contracts";
import { INCOMPATIBLE_SERVICE_MESSAGE, LocalServiceError } from "./local-service-error.ts";

export const FOLLOWING_SYNC_PATH = /^\/api\/accounts\/[^/]+\/following\/sync$/;

// Validate at both boundaries: an options tab can outlive its background worker.
export function validateLocalServiceResponse(path: string, data: unknown): void {
  if (path === "/health") {
    if (!data || typeof data !== "object"
      || (data as { apiVersion?: number }).apiVersion !== LOCAL_SERVICE_API_VERSION) {
      throw new LocalServiceError(INCOMPATIBLE_SERVICE_MESSAGE, "LOCAL_SERVICE_INCOMPATIBLE");
    }
  }
  if (path === "/api/settings") {
    const settings = data as Partial<ServerSettings> | null;
    if (!Array.isArray(settings?.accounts)) {
      throw new LocalServiceError(INCOMPATIBLE_SERVICE_MESSAGE, "LOCAL_SERVICE_INCOMPATIBLE");
    }
    if (!Array.isArray(settings.ai?.services) || !Array.isArray(settings.interactionPrompts)
      || !Array.isArray(settings.x?.cookies) || !settings.telegram) {
      throw new LocalServiceError("本地服务返回了不完整的配置，请重新连接", "LOCAL_SERVICE_INVALID_RESPONSE");
    }
  }
  if (FOLLOWING_SYNC_PATH.test(path)) {
    const status = data as Partial<FollowingSyncStatus> | null;
    const time = (value: unknown) => value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)));
    const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    const progress = status?.progress;
    if (!status || typeof status.enabled !== 'boolean' || !status.status || !['idle', 'running', 'partial', 'done', 'failed'].includes(status.status)
      || typeof status.pages !== 'number' || !Number.isSafeInteger(status.pages) || status.pages < 0 || status.pages > 5
      || !time(status.lastCompletedAt) || !time(status.nextRunAt) || (status.error !== null && typeof status.error !== 'string')
      || (progress !== null && (!progress || typeof progress !== 'object' || Array.isArray(progress)
        || !count(progress.followingPages) || typeof progress.complete !== 'boolean'))) {
      throw new LocalServiceError("本地服务返回了无效的关注同步状态", "LOCAL_SERVICE_INVALID_RESPONSE");
    }
  }
}
