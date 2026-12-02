package tn.fst.studentmanagement.exceptions;

public class DependencyUnavailableException extends RuntimeException {

    public DependencyUnavailableException(String service, Throwable cause) {
        super(service + " is unavailable, please retry later", cause);
    }
}