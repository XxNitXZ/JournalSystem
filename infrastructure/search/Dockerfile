# syntax=docker/dockerfile:1

# The Search service image (EPIC-05, US-05.01): Quarkus in JVM mode. Build from the repository root (context =
# repository root, filtered by the root .dockerignore):
#
#   docker build -f infrastructure/search/Dockerfile -t medicore-search:dev .
#
# infrastructure/build-images.sh (.ps1) runs it. Nothing secret is baked in: settings come from environment variables
# when the container starts (in Kubernetes from ConfigMaps and Secrets).

# ---- Stage 1: build the Quarkus application with the Maven Wrapper and JDK 21 ----
FROM eclipse-temurin:21-jdk AS build
WORKDIR /workspace

# Only the wrapper and this service: search is not a module of the root pom.xml (see services/search/pom.xml).
COPY mvnw ./
COPY .mvn .mvn
COPY services/search/pom.xml services/search/pom.xml
COPY services/search/src services/search/src

# Tests are not run here; they run with `./mvnw -f services/search verify`. The cache mount keeps downloaded
# dependencies between builds without putting them in any image layer.
RUN --mount=type=cache,target=/root/.m2 \
    sh ./mvnw --batch-mode --no-transfer-progress -DskipTests -f services/search package

# ---- Stage 2: Java 21 runtime with only the built application ----
FROM eclipse-temurin:21-jre-alpine AS runtime
WORKDIR /app

# Run as an unprivileged user instead of root (same uid/gid as the Spring images).
RUN addgroup -S -g 10001 medicore \
 && adduser -S -D -H -u 10001 -G medicore -s /sbin/nologin medicore

# Quarkus builds a folder, not one fat jar: quarkus-run.jar plus lib/, app/ and quarkus/. Copied in four steps, from
# least to most often changed, so a code change only replaces the small app/ layer. Owned by root, read-only for the
# application user.
COPY --from=build /workspace/services/search/target/quarkus-app/lib/ /app/lib/
COPY --from=build /workspace/services/search/target/quarkus-app/quarkus-run.jar /app/
COPY --from=build /workspace/services/search/target/quarkus-app/app/ /app/app/
COPY --from=build /workspace/services/search/target/quarkus-app/quarkus/ /app/quarkus/

# Quarkus listens on 0.0.0.0:8080 by default in the prod profile (docs/architecture.md §8).
EXPOSE 8080
LABEL org.opencontainers.image.title="medicore-search"

USER 10001:10001

# Let the JVM use up to 75 % of the container's memory limit (the default is 25 %). JBoss LogManager as Quarkus expects.
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=75.0", "-Djava.util.logging.manager=org.jboss.logmanager.LogManager", "-jar", "/app/quarkus-run.jar"]
