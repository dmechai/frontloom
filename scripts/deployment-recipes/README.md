# 可选的宿主机部署配方

默认不启用部署。以 `public-workspace` 中的 `demo` 项目为例：

1. 在宿主机的项目挂载范围之外准备仅管理员可修改的配方目录，如 `/srv/recipes`。创建名为 `demo` 的可执行文件，使用固定的项目路径和构建命令，成功返回 0，失败返回非零。不要执行来自可写项目目录的部署脚本。
2. 在 `.env` 中按容器内的项目绝对路径配置映射，重建服务。若改变了挂载位置，请相应调整路径。

```dotenv
FRONTLOOM_DEPLOYMENT_PROJECTS=/host/projects/demo=demo
FRONTLOOM_DEPLOYMENT_QUEUE=./data/deploy
```

3. 由宿主机上的低权限账户从仓库根目录定期串行调用队列处理脚本。第二个参数应对应容器内 `/app/deploy` 的宿主机目录。

```sh
bash scripts/deploy-domain.sh /srv/recipes ./data/deploy
```

配方名以小写英文字母开头，仅含小写字母、数字和连字符。不要将实际部署脚本、密钥或私有配置提交到仓库。
