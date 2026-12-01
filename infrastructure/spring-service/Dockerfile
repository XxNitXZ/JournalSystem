# syntax=docker/dockerfile:1

# One recipe for every Spring Boot microservice (NIT-359). Each build makes one independent image that contains only
# that service's jar. Build from the repository root (context = repository root, filtered by the root .dockerignore):
#
#   docker build -f infrastructure/spring-service/Dockerfile --build-arg SERVICE=identity  -t medicore-identity:dev  .
#   docker build -f infrastructure/spring-service/Dockerfile --build-arg SERVICE=clinical  -t medicore-clinical:dev  .
#   docker build -f infrastructure/spring-service/Dockerfile --build-arg SERVICE=messaging -t medicore-messaging:dev .
#
# infrastructure/build-images.sh (.ps1) runs all of them.
#
# Nothing secret is baked in. Every setting comes from environment variables when the container starts: DB_URL,
# <SERVICE>_DB_PASSWORD, JWT_SECRET, IDENTITY_URL/CLINICAL_URL, … (see each service's application.properties). In
# Kubernetes they come from ConfigMaps and Secrets (NIT-361).

# Which module to build: identity, clinical or messaging. Declared before the first FROM so both stages can use it.
ARG SERVICE

# ---- Stage 1: build the service's executable jar with the Maven Wrapper and JDK 21 ----
FROM eclipse-temurin:21-jdk AS build
ARG SERVICE
WORKDIR /workspace

RUN case "$SERVICE" in \
        identity|clinical|messaging) ;; \
        *) echo "Set --build-arg SERVICE=identity|clinical|messaging (got '$SERVICE')" >&2; exit 1 ;; \
    esac

# Maven reads the parent POM's <modules> list and stops if a listed module's pom.xml is missing, so every module POM
# is copied. Only the sources of `common` and the chosen service follow. Add a line here when a module is added.
COPY mvnw pom.xml ./
COPY .mvn .mvn
COPY services/common/pom.xml services/common/pom.xml
COPY services/monolith/pom.xml services/monolith/pom.xml
COPY services/identity/pom.xml services/identity/pom.xml
COPY services/clinical/pom.xml services/clinical/pom.xml
COPY services/messaging/pom.xml services/messaging/pom.xml
COPY services/common/src services/common/src
COPY services/${SERVICE}/src services/${SERVICE}/src

# Tests are not run here: some need a database, and building an image must not. They run with `./mvnw verify`.
# The cache mount keeps downloaded dependencies between builds without putting them in any image layer.
RUN --mount=type=cache,target=/root/.m2 \
    sh ./mvnw --batch-mode --no-transfer-progress -DskipTests -pl services/${SERVICE} -am package \
 && cp services/${SERVICE}/target/${SERVICE}-*.jar /workspace/app.jar

# ---- Stage 2: Java 21 runtime with only the jar ----
FROM eclipse-temurin:21-jre-alpine AS runtime
ARG SERVICE
WORKDIR /app

# Run as an unprivileged user instead of root.
RUN addgroup -S -g 10001 medicore \
 && adduser -S -D -H -u 10001 -G medicore -s /sbin/nologin medicore

# Owned by root, read-only for the application user.
COPY --from=build /workspace/app.jar /app/app.jar

# In a container every service listens on 8080 (docs/architecture.md §8); `docker run -p <host>:8080` picks the host
# port. Not a secret, so it can live in the image.
ENV SERVER_PORT=8080
EXPOSE 8080
LABEL org.opencontainers.image.title="medicore-${SERVICE}"

USER 10001:10001

# Let the JVM use up to 75 % of the container's memory limit (the default is 25 %).
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=75.0", "-jar", "/app/app.jar"]
