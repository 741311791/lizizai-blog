/**
 * 飞书 API 客户端
 */

const FEISHU_BASE_URL = 'https://open.feishu.cn/open-apis';

export interface FeishuFile {
  name: string;
  token: string;
  type: string;
  created_time: string;
  modified_time: string;
}

export interface FeishuBlock {
  block_id: string;
  block_type: number;
  parent_id?: string;
  children?: string[];
  [key: string]: any;
}

export interface WikiNode {
  node_token: string;
  obj_token: string;
  obj_type: string; // 'docx' | 'sheet' | 'bitable' | ...
  title: string;
  parent_node_token?: string;
  has_child: boolean;
  obj_edit_time: string; // 毫秒时间戳字符串
  obj_create_time: string; // 毫秒时间戳字符串
  node_type: string; // 'origin' | 'shortcut'
}

export class FeishuClient {
  private appId: string;
  private appSecret: string;
  private token: string | null = null;
  private tokenExpiry: number = 0;

  constructor(appId: string, appSecret: string) {
    this.appId = appId;
    this.appSecret = appSecret;
  }

  /**
   * 获取 tenant_access_token
   */
  async getToken(): Promise<string> {
    if (this.token && Date.now() < this.tokenExpiry) {
      return this.token;
    }

    const res = await fetch(`${FEISHU_BASE_URL}/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app_id: this.appId,
        app_secret: this.appSecret,
      }),
    });

    const data = await res.json() as any;
    if (data.code !== 0) {
      throw new Error(`Failed to get token: ${data.msg}`);
    }

    this.token = data.tenant_access_token as string;
    this.tokenExpiry = Date.now() + (data.expire - 300) * 1000;
    return this.token;
  }

  /**
   * 列出文件夹中的所有文件
   */
  async listFiles(folderToken: string): Promise<FeishuFile[]> {
    const token = await this.getToken();
    const files: FeishuFile[] = [];
    let pageToken: string | null = null;

    do {
      const url = new URL(`${FEISHU_BASE_URL}/drive/v1/files`);
      url.searchParams.set('folder_token', folderToken);
      url.searchParams.set('page_size', '50');
      if (pageToken) url.searchParams.set('page_token', pageToken);

      const res = await fetch(url.toString(), {
        headers: { 'Authorization': `Bearer ${token}` },
      });

      const data = await res.json() as any;
      if (data.code !== 0) {
        throw new Error(`Failed to list files: ${data.msg}`);
      }

      files.push(...(data.data?.files || []));
      pageToken = data.data?.next_page_token || null;
    } while (pageToken);

    return files;
  }

  /**
   * 获取文档的所有 blocks
   */
  async getDocumentBlocks(documentId: string): Promise<FeishuBlock[]> {
    const token = await this.getToken();
    const blocks: FeishuBlock[] = [];
    let pageToken: string | null = null;

    do {
      const url = new URL(`${FEISHU_BASE_URL}/docx/v1/documents/${documentId}/blocks`);
      url.searchParams.set('page_size', '500');
      if (pageToken) url.searchParams.set('page_token', pageToken);

      const res = await fetch(url.toString(), {
        headers: { 'Authorization': `Bearer ${token}` },
      });

      const data = await res.json() as any;
      if (data.code !== 0) {
        throw new Error(`Failed to get blocks: ${data.msg}`);
      }

      blocks.push(...(data.data?.items || []));
      pageToken = data.data?.page_token || null;
    } while (pageToken);

    return blocks;
  }

  /**
   * 获取文档基本信息
   */
  async getDocumentInfo(documentId: string): Promise<{ title: string; created_time?: string; modified_time?: string }> {
    const token = await this.getToken();

    const res = await fetch(`${FEISHU_BASE_URL}/docx/v1/documents/${documentId}`, {
      headers: { 'Authorization': `Bearer ${token}` },
    });

    const data = await res.json() as any;
    if (data.code !== 0) {
      throw new Error(`Failed to get document info: ${data.msg}`);
    }

    return {
      title: data.data?.document?.title || '',
    };
  }

  /**
   * 下载云盘中的任意文件（音频、HTML、CSS 等上传文件）
   * 使用 drive/v1/files/:file_token/download 端点
   */
  async downloadDriveFile(fileToken: string): Promise<ArrayBuffer> {
    const token = await this.getToken();

    // 飞书云盘文件下载 API：GET /drive/v1/files/:file_token/download
    const res = await fetch(`${FEISHU_BASE_URL}/drive/v1/files/${fileToken}/download`, {
      headers: { 'Authorization': `Bearer ${token}` },
      redirect: 'follow',
    });

    if (res.ok) {
      return await res.arrayBuffer();
    }

    // 如果直接下载失败，回退到 medias/batch_get_download_url
    console.warn(`File download failed (${res.status}), trying medias/batch_get_download_url`);
    const batchRes = await fetch(`${FEISHU_BASE_URL}/drive/v1/medias/batch_get_download_url`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ file_tokens: [fileToken] }),
    });

    const batchText = await batchRes.text();
    let batchData: any;
    try {
      batchData = JSON.parse(batchText);
    } catch {
      throw new Error(`Both download methods failed. batch response: ${batchText.slice(0, 200)}`);
    }

    if (batchData.code !== 0 || !batchData.data?.download_urls?.[0]?.download_url) {
      throw new Error(`Failed to download file ${fileToken}: code=${batchData.code}, msg=${batchData.msg}`);
    }

    const downloadUrl = batchData.data.download_urls[0].download_url;
    const fileRes = await fetch(downloadUrl);
    if (!fileRes.ok) {
      throw new Error(`Failed to download from temp URL: status=${fileRes.status}`);
    }
    return await fileRes.arrayBuffer();
  }

  /**
   * 递归列出文件夹下所有文件（含子文件夹）
   * 返回带相对路径的文件列表，用于 PPT 等文件夹的整体同步
   */
  async listAllFilesRecursive(
    folderToken: string,
    basePath: string = ''
  ): Promise<Array<FeishuFile & { path: string }>> {
    const items = await this.listFiles(folderToken);
    const result: Array<FeishuFile & { path: string }> = [];

    for (const item of items) {
      const itemPath = basePath ? `${basePath}/${item.name}` : item.name;

      if (item.type === 'folder') {
        // 递归进入子文件夹
        const subFiles = await this.listAllFilesRecursive(item.token, itemPath);
        result.push(...subFiles);
      } else {
        // 普通文件，记录相对路径
        result.push({ ...item, path: itemPath });
      }
    }

    return result;
  }

  /**
   * 列出知识空间节点（wiki/v2/spaces/:space_id/nodes）
   * parentNodeToken 缺省时返回顶层节点。
   * 分页封装：page_size=50 循环 page_token；权限过滤可能导致某页 items 为空但
   * has_more=true，必须继续翻页（research §2.1）
   */
  async listWikiNodes(spaceId: string, parentNodeToken?: string): Promise<WikiNode[]> {
    const token = await this.getToken();
    const nodes: WikiNode[] = [];
    let pageToken: string | null = null;

    do {
      const url = new URL(`${FEISHU_BASE_URL}/wiki/v2/spaces/${spaceId}/nodes`);
      url.searchParams.set('page_size', '50');
      if (parentNodeToken) url.searchParams.set('parent_node_token', parentNodeToken);
      if (pageToken) url.searchParams.set('page_token', pageToken);

      const res = await fetch(url.toString(), {
        headers: { 'Authorization': `Bearer ${token}` },
      });

      const data = await res.json() as any;
      if (data.code !== 0) {
        throw new Error(`Failed to list wiki nodes: ${data.msg}`);
      }

      for (const item of data.data?.items || []) {
        nodes.push({
          node_token: item.node_token,
          obj_token: item.obj_token || '',
          obj_type: item.obj_type || '',
          title: item.title || '',
          parent_node_token: item.parent_node_token,
          has_child: !!item.has_child,
          obj_edit_time: item.obj_edit_time || '0',
          obj_create_time: item.obj_create_time || '0',
          node_type: item.node_type || 'origin',
        });
      }
      pageToken = data.data?.has_more ? (data.data?.page_token || null) : null;
    } while (pageToken);

    return nodes;
  }

  /**
   * 下载图片
   * 飞书 docx 文档内嵌图片的 token 使用 drive/v1/medias/{file_token}/download 端点
   * 如果失败，回退到 batch_get_download_url
   */
  async downloadImage(imageToken: string): Promise<ArrayBuffer> {
    const token = await this.getToken();

    // 方法1：直接下载（适用于 docx 文档内嵌图片）
    try {
      const directRes = await fetch(
        `${FEISHU_BASE_URL}/drive/v1/medias/${imageToken}/download`,
        { headers: { 'Authorization': `Bearer ${token}` } }
      );

      if (directRes.ok) {
        const contentType = directRes.headers.get('content-type') || '';
        // 确认返回的是图片数据而非错误 JSON
        if (contentType.startsWith('image/') || contentType.startsWith('application/octet-stream')) {
          return await directRes.arrayBuffer();
        }
        // 可能返回了 JSON 错误，解析后尝试方法2
        const text = await directRes.text();
        try {
          const errData = JSON.parse(text);
          console.warn(`Direct download returned JSON (code=${errData.code}): ${errData.msg}`);
        } catch {
          // 不是 JSON，当作二进制数据返回
          return new TextEncoder().encode(text).buffer;
        }
      } else {
        console.warn(`Direct download failed with status ${directRes.status}`);
      }
    } catch (err) {
      console.warn('Direct download error:', err);
    }

    // 方法2：通过 batch_get_download_url 获取临时下载链接
    const res = await fetch(`${FEISHU_BASE_URL}/drive/v1/medias/batch_get_download_url`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        file_tokens: [imageToken],
      }),
    });

    const data = await res.json() as any;
    if (data.code !== 0 || !data.data?.download_urls?.[0]?.download_url) {
      throw new Error(`Failed to get image download URL (token=${imageToken}): code=${data.code}, msg=${data.msg}`);
    }

    const downloadUrl = data.data.download_urls[0].download_url;
    const imageRes = await fetch(downloadUrl);
    if (!imageRes.ok) {
      throw new Error(`Failed to download image from temp URL: status=${imageRes.status}`);
    }
    return await imageRes.arrayBuffer();
  }
}
