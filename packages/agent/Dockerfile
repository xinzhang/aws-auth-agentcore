# Optional container packaging (deploy with: cdk deploy -c artifact=container).
# AgentCore Runtime requires linux/arm64 images. Default deploy uses direct code (ZIP) instead.
FROM --platform=linux/arm64 public.ecr.aws/docker/library/python:3.13-slim
WORKDIR /app
COPY main.py .
EXPOSE 8080
USER 1000
CMD ["python", "main.py"]
