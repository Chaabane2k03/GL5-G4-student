package tn.fst.studentmanagement.command;

import feign.FeignException;
import io.github.resilience4j.circuitbreaker.annotation.CircuitBreaker;
import io.github.resilience4j.ratelimiter.annotation.RateLimiter;
import io.github.resilience4j.retry.annotation.Retry;
import org.springframework.stereotype.Service;
import tn.fst.studentmanagement.clients.CourseClient;
import tn.fst.studentmanagement.clients.StudentClient;
import tn.fst.studentmanagement.dto.CourseDto;
import tn.fst.studentmanagement.dto.StudentDto;
import tn.fst.studentmanagement.exceptions.DependencyUnavailableException;

@Service
public class ReferenceLookupService {

    private final StudentClient studentClient;
    private final CourseClient courseClient;

    public ReferenceLookupService(StudentClient studentClient, CourseClient courseClient) {
        this.studentClient = studentClient;
        this.courseClient = courseClient;
    }

    @Retry(name = "studentService")
    @RateLimiter(name = "studentService")
    @CircuitBreaker(name = "studentService", fallbackMethod = "studentFallback")
    public StudentDto getStudent(Long id) {
        return studentClient.getStudent(id);
    }

    @Retry(name = "courseService")
    @RateLimiter(name = "courseService")
    @CircuitBreaker(name = "courseService", fallbackMethod = "courseFallback")
    public CourseDto getCourse(Long id) {
        return courseClient.getCourse(id);
    }

    private StudentDto studentFallback(Long id, Throwable cause) {
        if (cause instanceof FeignException.NotFound notFound) {
            throw notFound;
        }
        throw new DependencyUnavailableException("student-service", cause);
    }

    private CourseDto courseFallback(Long id, Throwable cause) {
        if (cause instanceof FeignException.NotFound notFound) {
            throw notFound;
        }
        throw new DependencyUnavailableException("course-service", cause);
    }
}